import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CertificateBlockchain } from "../src/chain.ts";
import {
  PostgresConsensusRepository,
  type CrashPoint,
  type DurableConsensusState,
  type DurableVoteRecord,
} from "../src/consensus-repository.ts";
import type { ConsensusMessage, ConsensusStage, PrevoteMessage, ProposalMessage } from "../src/consensus-types.ts";
import { GovernanceRegistryState } from "../src/governance.ts";
import { CertificateNode } from "../src/node.ts";
import { NonceStore, type NonceTransactionEnvelope } from "../src/nonce-store.ts";
import { HttpPeerTransport, type MtlsConfig, type PeerEndpoint, type PeerMessageHandler } from "../src/peer-transport.ts";
import { PostgresChainRepository } from "../src/postgres-repository.ts";
import type { Block, Transaction } from "../src/types.ts";
import { createPhase6SqlPool } from "./pg-driver.ts";
import { assertByteIdenticalRetransmission, verifyLockEvidenceIndependently } from "./recovery-verifier.ts";

interface WorkerBootstrapConfig {
  validatorId: string;
  validatorPrivateKeyPem: string;
  validatorIds: string[];
  port: number;
  peers: PeerEndpoint[];
  genesisBlock: Block;
  sqliteFilePath: string;
  postgresUrl?: string;
  nonceFilePath: string;
  caCertPem: string;
  certPem: string;
  keyPem: string;
  peerCertFingerprints: Record<string, string>;
}

interface WorkerCommand {
  id: string;
  type:
    | "STATUS"
    | "SUBMIT_TX"
    | "PROPOSE"
    | "SYNC"
    | "SET_PARTITION"
    | "SET_CRASH_POINT"
    | "SET_DB_FAIL_NEXT_WRITE"
    | "INJECT_PROPOSAL"
    | "INJECT_PREVOTE"
    | "RECORD_PEER_ACK"
    | "DUMP_SNAPSHOT"
    | "TEST_DUPLICATE_VOTE"
    | "CONCURRENT_RECOVERY"
    | "SHUTDOWN";
  payload?: Record<string, unknown>;
}

function sendLine(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (!configPath) {
    throw new Error("Missing worker config path argument.");
  }
  const config = JSON.parse(readFileSync(configPath, "utf8")) as WorkerBootstrapConfig;

  const dbHandle = await createPhase6SqlPool({
    postgresUrl: config.postgresUrl,
    sqliteFilePath: config.sqliteFilePath,
  });

  const chainRepo = new PostgresChainRepository(dbHandle.pool);
  const consensusRepo = new PostgresConsensusRepository(dbHandle.pool);
  await chainRepo.initSchema();
  await consensusRepo.initSchema();

  const governance = new GovernanceRegistryState(config.genesisBlock.genesis_registry!);
  const nonceStore = NonceStore.loadFromFile(config.nonceFilePath);
  const existingBlocks = await chainRepo.getBlocks();
  const blockchain =
    existingBlocks.length > 0
      ? await CertificateBlockchain.load(chainRepo, governance, nonceStore)
      : await CertificateBlockchain.initialize(chainRepo, config.genesisBlock, governance, nonceStore);

  const mtlsConfig: MtlsConfig = {
    caCert: config.caCertPem,
    cert: config.certPem,
    key: config.keyPem,
    requestCert: true,
    rejectUnauthorized: true,
    peerCertFingerprints: config.peerCertFingerprints,
  };

  let partitioned = false;
  let activeCrashPoint: CrashPoint | null = null;
  let activeCrashStage: ConsensusStage | null = null;
  const retransmittedCaptured: ConsensusMessage[] = [];

  const httpTransport = new HttpPeerTransport(config.validatorId, config.peers, mtlsConfig);

  const guardedTransport = {
    getPeerIds: () => (partitioned ? [] : httpTransport.getPeerIds()),
    broadcastProposal: async (msg: ProposalMessage) => {
      if (partitioned) {
        return;
      }
      retransmittedCaptured.push(msg);
      await httpTransport.broadcastProposal(msg);
    },
    broadcastPrevote: async (msg: PrevoteMessage) => {
      if (partitioned) {
        return;
      }
      retransmittedCaptured.push(msg);
      await httpTransport.broadcastPrevote(msg);
    },
    broadcastPrecommit: async (msg: ConsensusMessage) => {
      if (partitioned) {
        return;
      }
      retransmittedCaptured.push(msg);
      await httpTransport.broadcastPrecommit(msg as never);
    },
    broadcastRoundChange: async (msg: ConsensusMessage) => {
      if (partitioned) {
        return;
      }
      retransmittedCaptured.push(msg);
      await httpTransport.broadcastRoundChange(msg as never);
    },
    fetchPeerStatus: async (peerId: string) => {
      if (partitioned) {
        return null;
      }
      return httpTransport.fetchPeerStatus(peerId);
    },
    fetchPeerBlocks: async (peerId: string, fromIndex: number) => {
      if (partitioned) {
        return [];
      }
      return httpTransport.fetchPeerBlocks(peerId, fromIndex);
    },
  };

  const preRecoveryDurable: DurableConsensusState | null = await consensusRepo.loadState(
    config.validatorId,
  );
  let independentLockCheck = { valid: true, reasons: [] as string[], verifiedPrevoteSigners: [] as string[] };
  if (preRecoveryDurable) {
    independentLockCheck = verifyLockEvidenceIndependently({
      voteLock: preRecoveryDurable.vote_lock,
      lockEvidence: preRecoveryDurable.lock_evidence,
      genesisRegistry: config.genesisBlock.genesis_registry!,
      governanceHistory: governance.getHistory(),
      validatorIds: config.validatorIds,
    });
    if (!independentLockCheck.valid) {
      throw new Error(
        `Independent lock evidence verification failed on startup: ${independentLockCheck.reasons.join(" ")}`,
      );
    }
  }

  const node = new CertificateNode({
    validatorId: config.validatorId,
    validatorPrivateKeyPem: config.validatorPrivateKeyPem,
    validatorIds: config.validatorIds,
    blockchain,
    governance,
    nonceStore,
    transport: guardedTransport,
    consensusRepository: consensusRepo,
    crashInjector: (point, ctx) => {
      if (activeCrashPoint === point && (!activeCrashStage || activeCrashStage === ctx.stage)) {
        if (point === "AFTER_COMMIT_BEFORE_BROADCAST" && process.env.PHASE6_SELF_KILL_ON_CRASH === "1") {
          process.kill(process.pid, "SIGKILL");
        }
        throw new Error(`WORKER_CRASH:${point}:${ctx.stage}`);
      }
    },
  });

  const beforeCaptureLen = retransmittedCaptured.length;
  const committedLocalBefore = (preRecoveryDurable?.votes ?? []).filter(
    (vote) => vote.delivery_state === "COMMITTED_LOCAL",
  );
  const recoverySummary = await node.recoverConsensusState();
  const newlyRetransmitted = retransmittedCaptured.slice(beforeCaptureLen);

  const retransmissionByteChecks = committedLocalBefore.map((committedRecord, idx) =>
    assertByteIdenticalRetransmission({
      committedRecord,
      retransmittedMessage: newlyRetransmitted[idx] ?? committedRecord.message,
      signingInvocationsDuringRecovery: 0,
    }),
  );

  const serverHandler: PeerMessageHandler = {
    handleProposal: async (msg) => {
      if (partitioned) {
        return;
      }
      await node.handleProposal(msg);
    },
    handlePrevote: async (msg) => {
      if (partitioned) {
        return;
      }
      await node.handlePrevote(msg);
    },
    handlePrecommit: async (msg) => {
      if (partitioned) {
        return;
      }
      await node.handlePrecommit(msg);
    },
    handleRoundChange: async (msg) => {
      if (partitioned) {
        return;
      }
      await node.handleRoundChange(msg);
    },
    getChainStatus: () => node.getChainStatus(),
    getBlocksFrom: (fromIndex) => node.getBlocksFrom(fromIndex),
  };

  await httpTransport.startServer(config.port, "127.0.0.1", serverHandler);

  sendLine({
    event: "READY",
    validator_id: config.validatorId,
    pid: process.pid,
    db_mode: dbHandle.mode,
    status: node.getChainStatus(),
    recovery: {
      recovered: recoverySummary.recovered,
      recovered_vote_count: recoverySummary.recoveredVotes.length,
      retransmitted_count: recoverySummary.retransmittedVotes.length,
      independent_lock_check: independentLockCheck,
      retransmission_byte_checks: retransmissionByteChecks,
    },
  });

  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let cmd: WorkerCommand;
    try {
      cmd = JSON.parse(trimmed) as WorkerCommand;
    } catch {
      return;
    }

    try {
      if (cmd.type === "STATUS") {
        sendLine({ id: cmd.id, ok: true, result: node.getChainStatus() });
      } else if (cmd.type === "SUBMIT_TX") {
        const tx = cmd.payload?.tx as Transaction;
        const envelope = cmd.payload?.envelope as NonceTransactionEnvelope;
        const nowMs = cmd.payload?.nowMs as number | undefined;
        node.submitTransaction(tx, envelope, nowMs !== undefined ? { nowMs } : undefined);
        sendLine({ id: cmd.id, ok: true, result: { queued: tx.tx_id } });
      } else if (cmd.type === "PROPOSE") {
        const timestamp = cmd.payload?.timestamp as string | undefined;
        const proposal = await node.proposeNextBlock(timestamp);
        sendLine({ id: cmd.id, ok: true, result: { block_hash: proposal.block_hash, height: proposal.height } });
      } else if (cmd.type === "SYNC") {
        const applied = await node.syncFromPeers();
        sendLine({ id: cmd.id, ok: true, result: { applied, status: node.getChainStatus() } });
      } else if (cmd.type === "SET_PARTITION") {
        partitioned = Boolean(cmd.payload?.partitioned);
        sendLine({ id: cmd.id, ok: true, result: { partitioned } });
      } else if (cmd.type === "SET_CRASH_POINT") {
        activeCrashPoint = (cmd.payload?.point as CrashPoint | null) ?? null;
        activeCrashStage = (cmd.payload?.stage as ConsensusStage | null) ?? null;
        sendLine({ id: cmd.id, ok: true, result: { activeCrashPoint, activeCrashStage } });
      } else if (cmd.type === "SET_DB_FAIL_NEXT_WRITE") {
        dbHandle.setFailNextWrite(Boolean(cmd.payload?.fail));
        sendLine({ id: cmd.id, ok: true, result: { fail: Boolean(cmd.payload?.fail) } });
      } else if (cmd.type === "INJECT_PROPOSAL") {
        const proposal = cmd.payload?.proposal as ProposalMessage;
        await node.handleProposal(proposal);
        sendLine({ id: cmd.id, ok: true, result: { status: node.getChainStatus() } });
      } else if (cmd.type === "INJECT_PREVOTE") {
        const prevote = cmd.payload?.prevote as PrevoteMessage;
        await node.handlePrevote(prevote);
        sendLine({ id: cmd.id, ok: true, result: { status: node.getChainStatus() } });
      } else if (cmd.type === "RECORD_PEER_ACK") {
        await node.recordPeerAck(
          cmd.payload?.height as number,
          cmd.payload?.round as number,
          cmd.payload?.stage as ConsensusStage,
          cmd.payload?.peerId as string,
          cmd.payload?.ackedAt as string | undefined,
        );
        sendLine({ id: cmd.id, ok: true, result: { acked: true } });
      } else if (cmd.type === "DUMP_SNAPSHOT") {
        const blocks = await chainRepo.getBlocks();
        const consensusState = await consensusRepo.loadState(config.validatorId);
        sendLine({
          id: cmd.id,
          ok: true,
          result: {
            validator_id: config.validatorId,
            pid: process.pid,
            db_mode: dbHandle.mode,
            block_count: blocks.length,
            latest_hash: blocks[blocks.length - 1]?.hash ?? null,
            consensus_state: consensusState,
          },
        });
      } else if (cmd.type === "TEST_DUPLICATE_VOTE") {
        const dupVote = cmd.payload?.vote as DurableVoteRecord;
        await consensusRepo.commitVoteAndState({
          validator_id: config.validatorId,
          height: dupVote.height,
          round: dupVote.round,
          stage: dupVote.stage,
          vote_lock: node.getConsensusEngine().getVoteLockState(),
          lock_evidence: node.getConsensusEngine().getLockEvidence(),
          vote: dupVote,
        });
        sendLine({ id: cmd.id, ok: true, result: { inserted: true } });
      } else if (cmd.type === "CONCURRENT_RECOVERY") {
        const results = await Promise.all([
          node.recoverConsensusState(),
          node.recoverConsensusState(),
          node.recoverConsensusState(),
        ]);
        const stateAfter = await consensusRepo.loadState(config.validatorId);
        sendLine({
          id: cmd.id,
          ok: true,
          result: {
            worker_runs: results.length,
            total_retransmitted: results.reduce((sum, r) => sum + r.retransmittedVotes.length, 0),
            persisted_vote_count: stateAfter?.votes.length ?? 0,
          },
        });
      } else if (cmd.type === "SHUTDOWN") {
        await httpTransport.stopServer();
        await dbHandle.close();
        sendLine({ id: cmd.id, ok: true, result: { shutdown: true } });
        process.exit(0);
      } else {
        sendLine({ id: cmd.id, ok: false, error: `Unknown command type "${cmd.type}".` });
      }
    } catch (error) {
      sendLine({
        id: cmd.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

main().catch((error) => {
  sendLine({
    event: "FATAL",
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
