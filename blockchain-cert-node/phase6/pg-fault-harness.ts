import assert from "node:assert/strict";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConsensusEngine } from "../src/consensus-engine.ts";
import {
  PostgresConsensusRepository,
  type DurableVoteRecord,
} from "../src/consensus-repository.ts";
import type { PrevoteMessage, VoteLockState } from "../src/consensus-types.ts";
import { generateEd25519KeyPair, signCanonicalPayload } from "../src/crypto.ts";
import type { SqlPool, SqlPoolClient } from "../src/postgres-repository.ts";
import type { GenesisRegistry } from "../src/types.ts";
import { assertByteIdenticalRetransmission } from "./recovery-verifier.ts";

export interface TcpFaultProxyHandle {
  port: number;
  armDropOnClientToken(token: string, dropMode: "BEFORE_FORWARD" | "AFTER_SERVER_REPLY_CHUNK"): void;
  close(): Promise<void>;
}

export async function createTcpFaultProxy(
  targetHost: string,
  targetPort: number,
): Promise<TcpFaultProxyHandle> {
  let armedToken: string | null = null;
  let armedMode: "BEFORE_FORWARD" | "AFTER_SERVER_REPLY_CHUNK" = "BEFORE_FORWARD";
  const sockets = new Set<Socket>();

  const server: Server = createServer((clientSocket) => {
    sockets.add(clientSocket);
    const upstream = createConnection({ host: targetHost, port: targetPort });
    sockets.add(upstream);

    let pendingDropOnReply = false;

    clientSocket.on("data", (chunk: Buffer) => {
      if (armedToken && chunk.includes(Buffer.from(armedToken, "utf8"))) {
        const mode = armedMode;
        armedToken = null;
        if (mode === "BEFORE_FORWARD") {
          clientSocket.destroy();
          upstream.destroy();
          return;
        }
        pendingDropOnReply = true;
      }
      if (!upstream.destroyed) {
        upstream.write(chunk);
      }
    });

    upstream.on("data", (chunk: Buffer) => {
      if (pendingDropOnReply) {
        pendingDropOnReply = false;
        clientSocket.destroy();
        upstream.destroy();
        return;
      }
      if (!clientSocket.destroyed) {
        clientSocket.write(chunk);
      }
    });

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    };

    clientSocket.on("close", cleanup);
    clientSocket.on("error", cleanup);
    upstream.on("close", cleanup);
    upstream.on("error", cleanup);
  });

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectPort(new Error("Failed to bind TCP fault proxy."));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return {
    port,
    armDropOnClientToken(token: string, dropMode: "BEFORE_FORWARD" | "AFTER_SERVER_REPLY_CHUNK") {
      armedToken = token;
      armedMode = dropMode;
    },
    async close() {
      for (const s of sockets) {
        s.destroy();
      }
      sockets.clear();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

interface PgModuleShape {
  Pool: new (config: { connectionString: string; max?: number }) => SqlPool & {
    on(event: string, listener: (err: Error) => void): void;
    end(): Promise<void>;
  };
}

export async function runLivePostgresFaultSuite(pgUrl: string): Promise<{
  backend_termination_mid_tx_rolled_back: boolean;
  commit_drop_before_server_clean: boolean;
  ambiguous_commit_drop_after_server_recovered: boolean;
  retransmission_byte_identical: boolean;
  conflicting_vote_rejected_after_recovery: boolean;
}> {
  const pgModuleName = "pg";
  const pgModule = (await import(pgModuleName)) as PgModuleShape;

  const directPool = new pgModule.Pool({ connectionString: pgUrl, max: 4 });
  directPool.on("error", () => {});
  const parsed = new URL(pgUrl);
  const proxy = await createTcpFaultProxy(
    parsed.hostname,
    Number.parseInt(parsed.port || "5432", 10),
  );
  const proxiedUrl = new URL(pgUrl);
  proxiedUrl.hostname = "127.0.0.1";
  proxiedUrl.port = String(proxy.port);
  const proxiedPool = new pgModule.Pool({ connectionString: proxiedUrl.toString(), max: 2 });
  proxiedPool.on("error", () => {});

  const validatorKey = generateEd25519KeyPair();
  const validatorIds = ["fault-v0", "fault-v1", "fault-v2", "fault-v3"] as const;
  const registry: GenesisRegistry = {
    network_id: "phase6-pg-fault-suite",
    validator_public_keys: {
      "fault-v0": validatorKey.publicKeyPem,
      "fault-v1": generateEd25519KeyPair().publicKeyPem,
      "fault-v2": generateEd25519KeyPair().publicKeyPem,
      "fault-v3": generateEd25519KeyPair().publicKeyPem,
    },
    issuer_public_keys: {},
    approver_public_keys: {},
    required_approvals: 2,
    revoked_key_ids: [],
  };

  try {
    const directRepo = new PostgresConsensusRepository(directPool);
    await directRepo.initSchema();
    await directPool.query("DELETE FROM consensus_votes WHERE validator_id = 'fault-v0'");
    await directPool.query("DELETE FROM consensus_state WHERE validator_id = 'fault-v0'");

    const victimClient = (await directPool.connect()) as SqlPoolClient & {
      on?: (event: string, listener: (err: Error) => void) => void;
    };
    victimClient.on?.("error", () => {});
    let victimTerminated = false;
    try {
      const pidRes = await victimClient.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const victimPid = pidRes.rows[0].pid;

      await victimClient.query("BEGIN");
      await victimClient.query(
        "INSERT INTO consensus_state (validator_id, height, round, stage, vote_lock_json, lock_evidence_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (validator_id) DO UPDATE SET height = EXCLUDED.height",
        ["fault-v0", 901, 0, "PREVOTE", "{}", "{}", new Date().toISOString()],
      );

      await directPool.query("SELECT pg_terminate_backend($1)", [victimPid]);

      await assert.rejects(() => victimClient.query("COMMIT"));
      victimTerminated = true;
    } finally {
      (victimClient.release as (destroy?: boolean) => void)(true);
    }
    assert.equal(victimTerminated, true);
    const stateAfterTerm = await directRepo.loadState("fault-v0");
    assert.equal(
      stateAfterTerm,
      null,
      "Backend termination mid-transaction must roll back cleanly with zero persisted state.",
    );

    const makePrevoteRecord = (height: number, blockHash: string): DurableVoteRecord => {
      const body = {
        height,
        round: 0,
        stage: "PREVOTE" as const,
        validator_id: "fault-v0",
        timestamp: new Date().toISOString(),
        block_hash: blockHash,
      };
      const message: PrevoteMessage = {
        ...body,
        signature_hex: signCanonicalPayload(body, validatorKey.privateKeyPem),
      };
      return {
        validator_id: "fault-v0",
        height,
        round: 0,
        stage: "PREVOTE",
        block_hash: blockHash,
        message,
        delivery_state: "COMMITTED_LOCAL",
        peer_acks: {},
        committed_at: new Date().toISOString(),
      };
    };

    const emptyLock = (height: number): VoteLockState => ({
      height,
      round: 0,
      locked_round: null,
      locked_block_hash: null,
      valid_round: null,
      valid_block_hash: null,
    });

    const safeProxiedPool: SqlPool = {
      query: (sql, params) => proxiedPool.query(sql, params),
      async connect() {
        const client = (await proxiedPool.connect()) as SqlPoolClient & {
          on?: (event: string, listener: (err: Error) => void) => void;
        };
        client.on?.("error", () => {});
        return {
          query: (sql, params) => client.query(sql, params),
          release: () => {
            try {
              (client.release as (err?: boolean) => void)(true);
            } catch {
              client.release();
            }
          },
        };
      },
    };
    const proxiedRepo = new PostgresConsensusRepository(safeProxiedPool);

    const voteBeforeDrop = makePrevoteRecord(902, "hash-before-commit-drop");
    await assert.rejects(() =>
      proxiedRepo.commitVoteAndState({
        validator_id: "fault-v0",
        height: 902,
        round: 0,
        stage: "PREVOTE",
        vote_lock: emptyLock(902),
        lock_evidence: {},
        vote: voteBeforeDrop,
        beforeCommitHook: () => {
          proxy.armDropOnClientToken("COMMIT", "BEFORE_FORWARD");
        },
      }),
    );
    const afterBeforeDrop = await directRepo.loadState("fault-v0");
    assert.equal(
      afterBeforeDrop?.votes.some((v) => v.height === 902) ?? false,
      false,
      "TCP drop before COMMIT reaches PostgreSQL must leave zero committed vote.",
    );

    const voteAmbiguous = makePrevoteRecord(903, "hash-ambiguous-commit");
    await assert.rejects(() =>
      proxiedRepo.commitVoteAndState({
        validator_id: "fault-v0",
        height: 903,
        round: 0,
        stage: "PREVOTE",
        vote_lock: emptyLock(903),
        lock_evidence: {},
        vote: voteAmbiguous,
        beforeCommitHook: () => {
          proxy.armDropOnClientToken("COMMIT", "AFTER_SERVER_REPLY_CHUNK");
        },
      }),
    );

    const committedOnServer = await directRepo.loadState("fault-v0");
    const persistedAmbiguous = committedOnServer?.votes.find((v) => v.height === 903);
    assert.ok(
      persistedAmbiguous,
      "Ambiguous commit drop after server COMMIT must have durably persisted vote on PostgreSQL.",
    );
    assert.equal(persistedAmbiguous.delivery_state, "COMMITTED_LOCAL");

    const retransmitted: PrevoteMessage[] = [];
    const recoveredEngine = new ConsensusEngine(
      "fault-v0",
      validatorKey.privateKeyPem,
      validatorIds,
      registry,
      903,
      {
        onBroadcastProposal: async () => {},
        onBroadcastPrevote: async (msg) => {
          retransmitted.push(msg);
        },
        onBroadcastPrecommit: async () => {},
        onBroadcastRoundChange: async () => {},
        onCommit: async () => {},
        getExpectedPreviousHash: () => "0".repeat(64),
      },
      undefined,
      undefined,
      directRepo,
    );

    const recoverySummary = await recoveredEngine.recoverConsensusState();
    assert.equal(recoverySummary.recovered, true);
    assert.equal(recoverySummary.retransmittedVotes.length, 1);
    assert.equal(retransmitted.length, 1);

    const byteCheck = assertByteIdenticalRetransmission({
      committedRecord: persistedAmbiguous,
      retransmittedMessage: retransmitted[0],
      signingInvocationsDuringRecovery: 0,
    });
    assert.equal(byteCheck.identical, true);

    const conflictBody = {
      height: 903,
      round: 0,
      stage: "PREVOTE" as const,
      validator_id: "fault-v0",
      timestamp: new Date().toISOString(),
      block_hash: "conflicting-hash-903",
    };
    const conflictVote: PrevoteMessage = {
      ...conflictBody,
      signature_hex: signCanonicalPayload(conflictBody, validatorKey.privateKeyPem),
    };
    await assert.rejects(
      () => recoveredEngine.handlePrevote(conflictVote),
      /Equivocation detected/,
    );

    await directPool.query("DELETE FROM consensus_votes WHERE validator_id = 'fault-v0'");
    await directPool.query("DELETE FROM consensus_state WHERE validator_id = 'fault-v0'");

    return {
      backend_termination_mid_tx_rolled_back: true,
      commit_drop_before_server_clean: true,
      ambiguous_commit_drop_after_server_recovered: true,
      retransmission_byte_identical: byteCheck.identical,
      conflicting_vote_rejected_after_recovery: true,
    };
  } finally {
    await proxy.close();
    await proxiedPool.end();
    await directPool.end();
  }
}

async function runCli(): Promise<void> {
  const pgUrl =
    process.env.PHASE6_FAULT_PG_URL?.trim() ||
    (process.env.PHASE6_PG_URLS ?? "").split(",")[0]?.trim();

  if (!pgUrl) {
    throw new Error(
      "PHASE6_FAULT_PG_URL (or PHASE6_PG_URLS) is required to run real PostgreSQL backend termination and ambiguous-commit fault tests.",
    );
  }

  const results = await runLivePostgresFaultSuite(pgUrl);
  console.log("Phase 6 real PostgreSQL fault suite passed:");
  console.log(JSON.stringify(results, null, 2));
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runCli().catch((error) => {
    console.error("Phase 6 PostgreSQL fault suite failed:", error);
    process.exit(1);
  });
}
