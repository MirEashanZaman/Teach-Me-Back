import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSaltHex } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { ConsensusEngine } from "./consensus-engine.ts";
import {
  JsonFileConsensusRepository,
  PostgresConsensusRepository,
  type CrashPoint,
  type DurableVoteRecord,
} from "./consensus-repository.ts";
import type { PrevoteMessage, ProposalMessage } from "./consensus-types.ts";
import { generateEd25519KeyPair, signCanonicalPayload } from "./crypto.ts";
import { GovernanceRegistryState } from "./governance.ts";
import { CertificateNode } from "./node.ts";
import { NonceStore } from "./nonce-store.ts";
import { InProcessPeerNetwork } from "./peer-transport.ts";
import type { SqlPool, SqlPoolClient, SqlQueryResult } from "./postgres-repository.ts";
import { createGenesisBlock } from "./registry.ts";
import { JsonFileChainRepository } from "./repository.ts";
import type { Block, CertificateHashInput, GenesisRegistry } from "./types.ts";

function createRecordingCallbacks(
  expectedPrevHash: string,
  sent: { proposals: ProposalMessage[]; prevotes: PrevoteMessage[]; precommits: unknown[]; roundChanges: unknown[] },
) {
  return {
    onBroadcastProposal: async (msg: ProposalMessage) => {
      sent.proposals.push(msg);
    },
    onBroadcastPrevote: async (msg: PrevoteMessage) => {
      sent.prevotes.push(msg);
    },
    onBroadcastPrecommit: async (msg: unknown) => {
      sent.precommits.push(msg);
    },
    onBroadcastRoundChange: async (msg: unknown) => {
      sent.roundChanges.push(msg);
    },
    onCommit: async () => {},
    getExpectedPreviousHash: () => expectedPrevHash,
  };
}

function createMockPgConsensusPool(): { pool: SqlPool; sqlLog: string[] } {
  const sqlLog: string[] = [];
  const seenKeys = new Set<string>();

  const client: SqlPoolClient = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<Row>> {
      sqlLog.push(sql.split(" ")[0]);
      if (sql.startsWith("INSERT INTO consensus_votes") && params) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        if (seenKeys.has(key)) {
          throw new Error("duplicate key value violates unique constraint consensus_votes_pkey");
        }
        seenKeys.add(key);
      }
      return { rows: [] };
    },
    release() {},
  };

  const pool: SqlPool = {
    async query<Row = Record<string, unknown>>(sql: string): Promise<SqlQueryResult<Row>> {
      sqlLog.push(sql.split(" ")[0]);
      return { rows: [] };
    },
    async connect(): Promise<SqlPoolClient> {
      return client;
    },
  };

  return { pool, sqlLog };
}

async function runPhase5Verification(): Promise<void> {
  const runId = Date.now();
  const tempPaths: string[] = [];

  try {
    const validatorIds = ["validator-0", "validator-1", "validator-2", "validator-3"] as const;
    const validatorKeys = Object.fromEntries(
      validatorIds.map((id) => [id, generateEd25519KeyPair()]),
    );
    const issuerKey = generateEd25519KeyPair();
    const approver1Key = generateEd25519KeyPair();
    const approver2Key = generateEd25519KeyPair();

    const genesisRegistry: GenesisRegistry = {
      network_id: "university-cert-net-phase5",
      validator_public_keys: Object.fromEntries(
        validatorIds.map((id) => [id, validatorKeys[id].publicKeyPem]),
      ),
      issuer_public_keys: { "registrar-office": issuerKey.publicKeyPem },
      approver_public_keys: {
        "dean-approver": approver1Key.publicKeyPem,
        "provost-approver": approver2Key.publicKeyPem,
      },
      required_approvals: 2,
      revoked_key_ids: [],
    };

    const genesisBlock = createGenesisBlock(
      genesisRegistry,
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      "2026-12-26T05:00:00.000Z",
    );

    const helperChainPath = join(tmpdir(), `cert-phase5-helper-${runId}.json`);
    tempPaths.push(helperChainPath);
    const helperChain = await CertificateBlockchain.initialize(
      new JsonFileChainRepository(helperChainPath),
      genesisBlock,
    );

    const certPayload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P5-0001",
      student_ref: "STU-5001",
      credential_type: "BSc",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const tx1 = helperChain.buildIssueTransaction({
      tx_id: "TX-P5-0001",
      timestamp: "2026-12-26T05:01:00.000Z",
      nonce: 1,
      payload: certPayload,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    const block1: Block = helperChain.createSignedBlock(
      [tx1],
      "validator-1",
      validatorKeys["validator-1"].privateKeyPem,
      "2026-12-26T05:01:01.000Z",
    );

    const unsignedProposal1 = {
      height: 1,
      round: 0,
      stage: "PROPOSE" as const,
      validator_id: "validator-1",
      timestamp: "2026-12-26T05:01:02.000Z",
      block_hash: block1.hash,
      block: block1,
      valid_round: null,
    };
    const proposal1: ProposalMessage = {
      ...unsignedProposal1,
      signature_hex: signCanonicalPayload(unsignedProposal1, validatorKeys["validator-1"].privateKeyPem),
    };

    const runCrashCase = async (targetPoint: CrashPoint) => {
      const repoPath = join(tmpdir(), `cert-phase5-${targetPoint}-${runId}.json`);
      tempPaths.push(repoPath);
      const repo = new JsonFileConsensusRepository(repoPath);
      const sent = { proposals: [] as ProposalMessage[], prevotes: [] as PrevoteMessage[], precommits: [] as unknown[], roundChanges: [] as unknown[] };
      const engine = new ConsensusEngine(
        "validator-0",
        validatorKeys["validator-0"].privateKeyPem,
        validatorIds,
        genesisRegistry,
        1,
        createRecordingCallbacks(genesisBlock.hash, sent),
        undefined,
        undefined,
        repo,
        (point, ctx) => {
          if (point === targetPoint && ctx.stage === "PREVOTE") {
            throw new Error(`SIMULATED_CRASH:${point}`);
          }
        },
      );
      await assert.rejects(() => engine.handleProposal(proposal1), new RegExp(`SIMULATED_CRASH:${targetPoint}`));
      return { repoPath, repo, sent };
    };

    const caseA = await runCrashCase("BEFORE_PERSIST");
    assert.equal(await caseA.repo.loadState("validator-0"), null, "BEFORE_PERSIST must persist nothing.");
    assert.equal(caseA.sent.prevotes.length, 0, "BEFORE_PERSIST must broadcast nothing.");

    const caseB = await runCrashCase("DURING_PERSIST");
    assert.equal(await caseB.repo.loadState("validator-0"), null, "DURING_PERSIST must roll back with no partial state.");
    assert.equal(caseB.sent.prevotes.length, 0, "DURING_PERSIST must broadcast nothing.");

    const caseC = await runCrashCase("AFTER_COMMIT_BEFORE_BROADCAST");
    assert.equal(caseC.sent.prevotes.length, 0, "AFTER_COMMIT_BEFORE_BROADCAST must not transmit before crash.");
    const persistedC = await caseC.repo.loadState("validator-0");
    assert.ok(persistedC, "AFTER_COMMIT_BEFORE_BROADCAST must have durable state on disk.");
    assert.equal(persistedC.votes.length, 1);
    assert.equal(persistedC.votes[0].delivery_state, "COMMITTED_LOCAL");
    assert.equal(persistedC.lock_evidence.locked_proposal?.block_hash, block1.hash);
    const originalCommittedSig = persistedC.votes[0].message.signature_hex;

    const sentAfterRestartC = { proposals: [] as ProposalMessage[], prevotes: [] as PrevoteMessage[], precommits: [] as unknown[], roundChanges: [] as unknown[] };
    const restartedEngineC = new ConsensusEngine(
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      validatorIds,
      genesisRegistry,
      1,
      createRecordingCallbacks(genesisBlock.hash, sentAfterRestartC),
      undefined,
      undefined,
      new JsonFileConsensusRepository(caseC.repoPath),
    );
    const recoveryC = await restartedEngineC.recoverConsensusState();
    assert.equal(recoveryC.recovered, true);
    assert.equal(recoveryC.retransmittedVotes.length, 1);
    assert.equal(sentAfterRestartC.prevotes.length, 1, "Restarted validator must re-transmit COMMITTED_LOCAL vote.");
    assert.equal(
      sentAfterRestartC.prevotes[0].signature_hex,
      originalCommittedSig,
      "Re-transmitted vote must preserve original signature without re-signing.",
    );
    const afterRetransmitC = await caseC.repo.loadState("validator-0");
    assert.equal(afterRetransmitC?.votes[0].delivery_state, "TRANSMITTED");

    const conflictingPrevoteUnsigned = {
      height: 1,
      round: 0,
      stage: "PREVOTE" as const,
      validator_id: "validator-0",
      timestamp: "2026-12-26T05:02:00.000Z",
      block_hash: "conflicting-hash-after-restart",
    };
    const conflictingPrevote: PrevoteMessage = {
      ...conflictingPrevoteUnsigned,
      signature_hex: signCanonicalPayload(conflictingPrevoteUnsigned, validatorKeys["validator-0"].privateKeyPem),
    };
    await assert.rejects(
      () => restartedEngineC.handlePrevote(conflictingPrevote),
      /Equivocation detected/,
    );

    const caseD = await runCrashCase("AFTER_BROADCAST");
    assert.equal(caseD.sent.prevotes.length, 1);
    const persistedD = await caseD.repo.loadState("validator-0");
    assert.equal(persistedD?.votes[0].delivery_state, "TRANSMITTED");

    const sentAfterRestartD = { proposals: [] as ProposalMessage[], prevotes: [] as PrevoteMessage[], precommits: [] as unknown[], roundChanges: [] as unknown[] };
    const restartedEngineD = new ConsensusEngine(
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      validatorIds,
      genesisRegistry,
      1,
      createRecordingCallbacks(genesisBlock.hash, sentAfterRestartD),
      undefined,
      undefined,
      new JsonFileConsensusRepository(caseD.repoPath),
    );
    const recoveryD = await restartedEngineD.recoverConsensusState();
    assert.equal(recoveryD.retransmittedVotes.length, 0, "Already TRANSMITTED vote must not be re-transmitted on restart.");
    await restartedEngineD.recordPeerAck(1, 0, "PREVOTE", "validator-2", "2026-12-26T05:03:00.000Z");
    const ackedStateD = await caseD.repo.loadState("validator-0");
    assert.equal(ackedStateD?.votes[0].delivery_state, "PEER_ACKED");
    assert.equal(ackedStateD?.votes[0].peer_acks["validator-2"], "2026-12-26T05:03:00.000Z");
    await assert.rejects(
      () => restartedEngineD.handlePrevote(conflictingPrevote),
      /Equivocation detected/,
    );

    const lockRepoPath = join(tmpdir(), `cert-phase5-lock-evidence-${runId}.json`);
    const lockChainPath = join(tmpdir(), `cert-phase5-lock-chain-${runId}.json`);
    const lockNoncePath = join(tmpdir(), `cert-phase5-lock-nonce-${runId}.json`);
    tempPaths.push(lockRepoPath, lockChainPath, lockNoncePath);

    const lockGov = new GovernanceRegistryState(genesisRegistry);
    const lockNonceStore = NonceStore.loadFromFile(lockNoncePath);
    const lockChain = await CertificateBlockchain.initialize(
      new JsonFileChainRepository(lockChainPath),
      genesisBlock,
      lockGov,
      lockNonceStore,
    );
    const lockNetwork = new InProcessPeerNetwork();
    const lockNode = new CertificateNode({
      validatorId: "validator-0",
      validatorPrivateKeyPem: validatorKeys["validator-0"].privateKeyPem,
      validatorIds,
      blockchain: lockChain,
      governance: lockGov,
      nonceStore: lockNonceStore,
      transport: lockNetwork.createTransport("validator-0"),
      consensusRepository: new JsonFileConsensusRepository(lockRepoPath),
    });

    await assert.rejects(
      () => lockNode.handleProposal(proposal1),
      /must run recoverConsensusState\(\)/,
    );
    await lockNode.recoverConsensusState();
    await lockNode.handleProposal(proposal1);

    for (const peerId of ["validator-1", "validator-2"] as const) {
      const pvUnsigned = {
        height: 1,
        round: 0,
        stage: "PREVOTE" as const,
        validator_id: peerId,
        timestamp: "2026-12-26T05:04:00.000Z",
        block_hash: block1.hash,
      };
      const pv: PrevoteMessage = {
        ...pvUnsigned,
        signature_hex: signCanonicalPayload(pvUnsigned, validatorKeys[peerId].privateKeyPem),
      };
      await lockNode.handlePrevote(pv);
    }

    const reloadedLockChain = await CertificateBlockchain.load(
      new JsonFileChainRepository(lockChainPath),
      lockGov,
      lockNonceStore,
    );
    const restartedLockNode = new CertificateNode({
      validatorId: "validator-0",
      validatorPrivateKeyPem: validatorKeys["validator-0"].privateKeyPem,
      validatorIds,
      blockchain: reloadedLockChain,
      governance: lockGov,
      nonceStore: lockNonceStore,
      transport: lockNetwork.createTransport("validator-0"),
      consensusRepository: new JsonFileConsensusRepository(lockRepoPath),
    });
    const lockRecovery = await restartedLockNode.recoverConsensusState();
    assert.equal(restartedLockNode.getConsensusEngine().getVoteLockState().locked_block_hash, block1.hash);
    assert.equal(restartedLockNode.getConsensusEngine().getVoteLockState().locked_round, 0);
    assert.equal(lockRecovery.lockEvidence.locked_proposal?.block_hash, block1.hash);
    assert.equal(lockRecovery.lockEvidence.prevote_proof?.length, 3);

    const dupVoteRecord: DurableVoteRecord = {
      validator_id: "validator-0",
      height: 1,
      round: 0,
      stage: "PREVOTE",
      block_hash: "other-hash",
      message: conflictingPrevote,
      delivery_state: "COMMITTED_LOCAL",
      peer_acks: {},
      committed_at: "2026-12-26T05:05:00.000Z",
    };
    await assert.rejects(
      () =>
        caseC.repo.commitVoteAndState({
          validator_id: "validator-0",
          height: 1,
          round: 0,
          stage: "PREVOTE",
          vote_lock: restartedEngineC.getVoteLockState(),
          lock_evidence: {},
          vote: dupVoteRecord,
        }),
      /Unique constraint violation/,
    );

    const pgMock = createMockPgConsensusPool();
    const pgConsensusRepo = new PostgresConsensusRepository(pgMock.pool);
    await pgConsensusRepo.commitVoteAndState({
      validator_id: "validator-0",
      height: 1,
      round: 0,
      stage: "PREVOTE",
      vote_lock: restartedEngineC.getVoteLockState(),
      lock_evidence: {},
      vote: dupVoteRecord,
    });
    await assert.rejects(
      () =>
        pgConsensusRepo.commitVoteAndState({
          validator_id: "validator-0",
          height: 1,
          round: 0,
          stage: "PREVOTE",
          vote_lock: restartedEngineC.getVoteLockState(),
          lock_evidence: {},
          vote: dupVoteRecord,
        }),
      /unique constraint/,
    );
    assert.equal(pgMock.sqlLog[pgMock.sqlLog.length - 1], "ROLLBACK");

    console.log("Phase 5 verification passed:");
    console.log(
      JSON.stringify(
        {
          crash_before_persist_clean: true,
          crash_during_persist_rolled_back: true,
          crash_after_commit_retransmitted_without_resign: true,
          crash_after_broadcast_recovered_and_peer_acked: true,
          lock_evidence_reconstructed_after_restart: true,
          unique_vote_constraint_enforced_file_and_pg: true,
        },
        null,
        2,
      ),
    );
  } finally {
    for (const filePath of tempPaths) {
      rmSync(filePath, { force: true });
    }
  }
}

runPhase5Verification().catch((error) => {
  console.error("Phase 5 verification failed:", error);
  process.exit(1);
});
