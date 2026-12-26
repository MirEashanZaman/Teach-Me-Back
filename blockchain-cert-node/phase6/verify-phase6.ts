import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { generateSaltHex } from "../src/canonical.ts";
import { CertificateBlockchain } from "../src/chain.ts";
import { selectRoundRobinProposer } from "../src/consensus-engine.ts";
import type { DurableVoteRecord } from "../src/consensus-repository.ts";
import type { PrevoteMessage, ProposalMessage } from "../src/consensus-types.ts";
import { generateEd25519KeyPair, signCanonicalPayload } from "../src/crypto.ts";
import type { PeerEndpoint } from "../src/peer-transport.ts";
import { createGenesisBlock } from "../src/registry.ts";
import { JsonFileChainRepository } from "../src/repository.ts";
import type { CertificateHashInput, GenesisRegistry } from "../src/types.ts";
import { generatePhase6MtlsPki } from "./pki.ts";
import { runPostgresPreflight, type PgPreflightResult } from "./pg-preflight.ts";
import { verifyLockEvidenceIndependently } from "./recovery-verifier.ts";

const DISCLAIMER =
  "DISCLAIMER: Passing Phase 6 validates the tested distributed infrastructure conditions only and does not constitute full production security certification.";

interface WorkerHandle {
  validatorId: string;
  configPath: string;
  child: ChildProcess;
  readyInfo: Record<string, unknown>;
  sendCommand(type: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  killSigkill(): Promise<void>;
  shutdown(): Promise<void>;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate free loopback port."));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForHeight(
  workers: WorkerHandle[],
  targetHeight: number,
  timeoutMs: number = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const statuses = await Promise.all(workers.map((w) => w.sendCommand("STATUS")));
    if (statuses.every((s) => (s.height as number) >= targetHeight)) {
      return;
    }
    await sleep(80);
  }
  throw new Error(`Timed out waiting for validators to reach height ${targetHeight}.`);
}

function spawnValidatorWorker(
  validatorId: string,
  configPath: string,
  logFilePath: string,
  extraEnv?: Record<string, string>,
): Promise<WorkerHandle> {
  return new Promise((resolveWorker, rejectWorker) => {
    const workerScript = resolve(process.cwd(), "phase6", "validator-worker.ts");
    const child = spawn(process.execPath, [workerScript, configPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(extraEnv ?? {}) },
    });

    const pending = new Map<
      string,
      { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    let seq = 0;
    let readyResolved = false;

    const logEvent = (stream: string, line: string) => {
      appendFileSync(
        logFilePath,
        `${JSON.stringify({ ts: new Date().toISOString(), validator_id: validatorId, stream, line })}\n`,
        "utf8",
      );
    };

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      logEvent("stdout", line);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.event === "READY" && !readyResolved) {
        readyResolved = true;
        resolveWorker(handle);
        return;
      }
      if (msg.event === "FATAL" && !readyResolved) {
        readyResolved = true;
        rejectWorker(new Error(`Worker ${validatorId} fatal startup error: ${String(msg.error)}`));
        return;
      }
      const id = msg.id as string | undefined;
      if (id && pending.has(id)) {
        const entry = pending.get(id)!;
        pending.delete(id);
        if (msg.ok) {
          entry.resolve((msg.result ?? {}) as Record<string, unknown>);
        } else {
          entry.reject(new Error(String(msg.error ?? "Worker command failed")));
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      logEvent("stderr", chunk.toString("utf8").trim());
    });

    child.on("exit", (code, signal) => {
      logEvent("exit", JSON.stringify({ code, signal }));
      for (const entry of pending.values()) {
        entry.reject(new Error(`Worker ${validatorId} exited (code=${code}, signal=${signal}).`));
      }
      pending.clear();
      if (!readyResolved) {
        readyResolved = true;
        rejectWorker(new Error(`Worker ${validatorId} exited before READY (code=${code}, signal=${signal}).`));
      }
    });

    const handle: WorkerHandle = {
      validatorId,
      configPath,
      child,
      readyInfo: {},
      sendCommand(type: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
        return new Promise((resolveCmd, rejectCmd) => {
          const id = `${validatorId}-${++seq}`;
          pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
          child.stdin!.write(`${JSON.stringify({ id, type, payload })}\n`);
        });
      },
      killSigkill(): Promise<void> {
        return new Promise((resolveKill) => {
          if (child.exitCode !== null || child.killed) {
            resolveKill();
            return;
          }
          child.once("exit", () => resolveKill());
          child.kill("SIGKILL");
        });
      },
      async shutdown(): Promise<void> {
        if (child.exitCode !== null || child.killed) {
          return;
        }
        try {
          await handle.sendCommand("SHUTDOWN");
        } catch {
          child.kill("SIGKILL");
        }
      },
    };

    const origResolve = resolveWorker;
    rl.prependListener("line", (line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.event === "READY") {
          handle.readyInfo = parsed;
        }
      } catch {
        return;
      }
    });
    void origResolve;
  });
}

async function runPhase6Verification(): Promise<void> {
  const runId = Date.now();
  const artifactDir =
    process.env.PHASE6_ARTIFACT_DIR ||
    resolve(process.cwd(), "phase6", "artifacts", `run-${runId}`);
  mkdirSync(artifactDir, { recursive: true });

  const workDir = join(tmpdir(), `blockchain-cert-phase6-${runId}`);
  mkdirSync(workDir, { recursive: true });

  const logFilePath = join(artifactDir, "process-logs.jsonl");
  const timeline: Array<{ ts: string; step: string; detail: unknown }> = [];
  const recordTimeline = (step: string, detail: unknown) => {
    timeline.push({ ts: new Date().toISOString(), step, detail });
  };

  const requirePg =
    process.env.PHASE6_REQUIRE_PG === "1" ||
    (process.env.PHASE6_PG_URLS ?? "").trim().length > 0;

  let pgPreflight: PgPreflightResult | null = null;
  let pgUrls: string[] = [];
  if (requirePg) {
    pgPreflight = await runPostgresPreflight(process.env.PHASE6_PG_URLS);
    pgUrls = pgPreflight.urls;
    recordTimeline("postgres_preflight_passed", {
      instance_count: pgPreflight.instances.length,
      all_postgres_16: pgPreflight.all_postgres_16,
      instances: pgPreflight.instances,
    });
  }

  const validatorIds = ["validator-0", "validator-1", "validator-2", "validator-3"] as const;
  const validatorKeys = Object.fromEntries(
    validatorIds.map((id) => [id, generateEd25519KeyPair()]),
  );
  const issuerKey = generateEd25519KeyPair();
  const approver1Key = generateEd25519KeyPair();
  const approver2Key = generateEd25519KeyPair();

  const pki = generatePhase6MtlsPki(validatorIds);
  const ports = await Promise.all(validatorIds.map(() => allocateFreePort()));
  const peers: PeerEndpoint[] = validatorIds.map((id, idx) => ({
    validator_id: id,
    base_url: `https://127.0.0.1:${ports[idx]}`,
  }));

  const genesisRegistry: GenesisRegistry = {
    network_id: "university-cert-net-phase6",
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
    "2026-12-26T06:00:00.000Z",
  );

  const helperChain = await CertificateBlockchain.initialize(
    new JsonFileChainRepository(join(workDir, "helper-chain.json")),
    genesisBlock,
  );

  const configPaths: Record<string, string> = {};
  for (let i = 0; i < validatorIds.length; i += 1) {
    const id = validatorIds[i];
    const cfgPath = join(workDir, `${id}-config.json`);
    configPaths[id] = cfgPath;
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          validatorId: id,
          validatorPrivateKeyPem: validatorKeys[id].privateKeyPem,
          validatorIds,
          port: ports[i],
          peers,
          genesisBlock,
          sqliteFilePath: join(workDir, `${id}.sqlite`),
          postgresUrl: pgUrls[i],
          nonceFilePath: join(workDir, `${id}-nonces.json`),
          caCertPem: pki.caCertPem,
          certPem: pki.validators[id].certPem,
          keyPem: pki.validators[id].keyPem,
          peerCertFingerprints: pki.peerCertFingerprints,
        },
        null,
        2,
      ),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  const workers = new Map<string, WorkerHandle>();

  try {
    for (const id of validatorIds) {
      const handle = await spawnValidatorWorker(id, configPaths[id], logFilePath);
      workers.set(id, handle);
    }
    recordTimeline("workers_started", {
      count: workers.size,
      pids: Object.fromEntries(Array.from(workers.entries()).map(([id, w]) => [id, w.child.pid])),
      mtls_enabled: true,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const cert1: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P6-0001",
      student_ref: "STU-6001",
      credential_type: "BSc",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const tx1 = helperChain.buildIssueTransaction({
      tx_id: "TX-P6-0001",
      timestamp: nowIso,
      nonce: 1,
      payload: cert1,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    const proposer1Id = selectRoundRobinProposer(validatorIds, 1, 0);
    await workers.get(proposer1Id)!.sendCommand("SUBMIT_TX", {
      tx: tx1,
      envelope: { tx_id: tx1.tx_id, signer_id: tx1.issuer_id, nonce: 1, timestamp: tx1.timestamp },
      nowMs,
    });
    await workers.get(proposer1Id)!.sendCommand("PROPOSE", { timestamp: nowIso });
    await waitForHeight(Array.from(workers.values()), 1);

    const h1Statuses = await Promise.all(
      validatorIds.map((id) => workers.get(id)!.sendCommand("STATUS")),
    );
    const h1Hashes = new Set(h1Statuses.map((s) => s.latest_hash));
    assert.equal(h1Hashes.size, 1, "All 4 independent processes must agree on block 1 hash over mTLS.");
    recordTimeline("block_1_finalized_mtls", { block_hash: h1Statuses[0].latest_hash });

    await sleep(50);
    await workers.get("validator-0")!.sendCommand("RECORD_PEER_ACK", {
      height: 1,
      round: 0,
      stage: "PREVOTE",
      peerId: "validator-2",
      ackedAt: new Date().toISOString(),
    });
    const snapAfterAck = await workers.get("validator-0")!.sendCommand("DUMP_SNAPSHOT");
    const v0Votes = ((snapAfterAck.consensus_state as Record<string, unknown>)?.votes ?? []) as DurableVoteRecord[];
    const ackedPrevote = v0Votes.find((v) => v.height === 1 && v.round === 0 && v.stage === "PREVOTE");
    assert.equal(ackedPrevote?.delivery_state, "PEER_ACKED");
    assert.ok(ackedPrevote?.peer_acks["validator-2"]);
    recordTimeline("delayed_peer_ack_verified", { delivery_state: ackedPrevote?.delivery_state });

    await assert.rejects(
      () =>
        workers.get("validator-0")!.sendCommand("TEST_DUPLICATE_VOTE", {
          vote: ackedPrevote,
        }),
      /UNIQUE constraint|unique constraint/i,
    );
    recordTimeline("duplicate_vote_rejected_by_sql_pk", { ok: true });

    await workers.get("validator-3")!.sendCommand("SET_PARTITION", { partitioned: true });
    const cert2: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P6-0002",
      student_ref: "STU-6002",
      credential_type: "MSc",
      program: "Distributed Systems",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const tx2 = helperChain.buildIssueTransaction({
      tx_id: "TX-P6-0002",
      timestamp: nowIso,
      nonce: 2,
      payload: cert2,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    const proposer2Id = selectRoundRobinProposer(validatorIds, 2, 0);
    await workers.get(proposer2Id)!.sendCommand("SUBMIT_TX", {
      tx: tx2,
      envelope: { tx_id: tx2.tx_id, signer_id: tx2.issuer_id, nonce: 2, timestamp: tx2.timestamp },
      nowMs,
    });
    await workers.get(proposer2Id)!.sendCommand("PROPOSE", { timestamp: nowIso });
    await waitForHeight(
      [workers.get("validator-0")!, workers.get("validator-1")!, workers.get("validator-2")!],
      2,
    );
    const partitionedStatus = await workers.get("validator-3")!.sendCommand("STATUS");
    assert.equal(partitionedStatus.height, 1, "Partitioned validator-3 must stay at height 1.");

    await workers.get("validator-3")!.sendCommand("SET_PARTITION", { partitioned: false });
    const syncRes = await workers.get("validator-3")!.sendCommand("SYNC");
    assert.equal(syncRes.applied, 1, "Healed validator-3 must catch up block 2 via mTLS /chain/blocks.");
    recordTimeline("partition_and_catchup_sync_verified", { synced_blocks: syncRes.applied });

    const block2FromV0 = await workers.get("validator-0")!.sendCommand("STATUS");
    const dummyBlock3 = {
      index: 3,
      timestamp: nowIso,
      previous_hash: block2FromV0.latest_hash as string,
      validator_id: "validator-3",
      transactions: [],
    };
    const block3Header = {
      ...dummyBlock3,
      validator_signature: signCanonicalPayload(dummyBlock3, validatorKeys["validator-3"].privateKeyPem),
      hash: "",
    };
    const helperBlocks = helperChain.getBlocks();
    void helperBlocks;
    const h3Block = {
      ...dummyBlock3,
      validator_signature: block3Header.validator_signature,
      hash: (await import("../src/canonical.ts")).hashBlockBody(dummyBlock3),
    };
    const unsignedProposal3 = {
      height: 3,
      round: 0,
      stage: "PROPOSE" as const,
      validator_id: "validator-3",
      timestamp: nowIso,
      block_hash: h3Block.hash,
      block: h3Block,
      valid_round: null,
    };
    const proposal3: ProposalMessage = {
      ...unsignedProposal3,
      signature_hex: signCanonicalPayload(unsignedProposal3, validatorKeys["validator-3"].privateKeyPem),
    };

    await workers.get("validator-2")!.sendCommand("SET_PARTITION", { partitioned: true });
    await workers.get("validator-2")!.sendCommand("SET_DB_FAIL_NEXT_WRITE", { fail: true });
    await assert.rejects(
      () => workers.get("validator-2")!.sendCommand("INJECT_PROPOSAL", { proposal: proposal3 }),
      /connection loss/,
    );
    const snapAfterDbFail = await workers.get("validator-2")!.sendCommand("DUMP_SNAPSHOT");
    const v2VotesAfterFail = ((snapAfterDbFail.consensus_state as Record<string, unknown>)?.votes ?? []) as DurableVoteRecord[];
    assert.equal(
      v2VotesAfterFail.some((v) => v.height === 3),
      false,
      "DB failure must roll back with zero partial height-3 vote persisted.",
    );
    recordTimeline("db_connection_loss_rollback_verified", { partial_votes: 0 });

    await workers.get("validator-0")!.sendCommand("SET_PARTITION", { partitioned: true });
    await workers.get("validator-0")!.sendCommand("SET_CRASH_POINT", {
      point: "AFTER_COMMIT_BEFORE_BROADCAST",
      stage: "PREVOTE",
    });
    await assert.rejects(
      () => workers.get("validator-0")!.sendCommand("INJECT_PROPOSAL", { proposal: proposal3 }),
      /WORKER_CRASH:AFTER_COMMIT_BEFORE_BROADCAST:PREVOTE/,
    );
    await workers.get("validator-0")!.killSigkill();
    recordTimeline("validator_0_sigkill_after_commit", { height: 3, stage: "PREVOTE" });

    const restartedV0 = await spawnValidatorWorker("validator-0", configPaths["validator-0"], logFilePath);
    workers.set("validator-0", restartedV0);
    const recoveryInfo = restartedV0.readyInfo.recovery as {
      recovered: boolean;
      retransmitted_count: number;
      independent_lock_check: { valid: boolean };
      retransmission_byte_checks: Array<{ identical: boolean; reasons: string[] }>;
    };
    assert.equal(recoveryInfo.recovered, true);
    assert.equal(recoveryInfo.retransmitted_count, 1);
    assert.equal(recoveryInfo.independent_lock_check.valid, true);
    assert.equal(recoveryInfo.retransmission_byte_checks.length, 1);
    assert.equal(recoveryInfo.retransmission_byte_checks[0].identical, true);
    recordTimeline("sigkill_restart_byte_identical_retransmit", recoveryInfo);

    await restartedV0.killSigkill();
    const restartedV0Again = await spawnValidatorWorker("validator-0", configPaths["validator-0"], logFilePath);
    workers.set("validator-0", restartedV0Again);
    const secondRecovery = restartedV0Again.readyInfo.recovery as { retransmitted_count: number };
    assert.equal(
      secondRecovery.retransmitted_count,
      0,
      "Second restart after recovery must not re-transmit already TRANSMITTED votes.",
    );

    const concurrentRes = await restartedV0Again.sendCommand("CONCURRENT_RECOVERY");
    assert.equal(concurrentRes.total_retransmitted, 0);
    recordTimeline("restart_during_recovery_and_concurrent_workers", concurrentRes);

    const validPrevotesForH3: PrevoteMessage[] = (["validator-0", "validator-1", "validator-2"] as const).map(
      (vid) => {
        const body = {
          height: 3,
          round: 0,
          stage: "PREVOTE" as const,
          validator_id: vid,
          timestamp: nowIso,
          block_hash: h3Block.hash,
        };
        return {
          ...body,
          signature_hex: signCanonicalPayload(body, validatorKeys[vid].privateKeyPem),
        };
      },
    );
    const goodLockCheck = verifyLockEvidenceIndependently({
      voteLock: {
        height: 3,
        round: 0,
        locked_round: 0,
        locked_block_hash: h3Block.hash,
        valid_round: 0,
        valid_block_hash: h3Block.hash,
      },
      lockEvidence: {
        locked_proposal: proposal3,
        prevote_proof: validPrevotesForH3,
      },
      genesisRegistry,
      governanceHistory: [],
      validatorIds,
    });
    assert.equal(goodLockCheck.valid, true);
    assert.equal(goodLockCheck.verifiedPrevoteSigners.length, 3);

    const badLockCheck = verifyLockEvidenceIndependently({
      voteLock: {
        height: 3,
        round: 0,
        locked_round: 0,
        locked_block_hash: h3Block.hash,
        valid_round: 0,
        valid_block_hash: h3Block.hash,
      },
      lockEvidence: {
        locked_proposal: proposal3,
        prevote_proof: validPrevotesForH3.slice(0, 2),
      },
      genesisRegistry,
      governanceHistory: [],
      validatorIds,
    });
    assert.equal(badLockCheck.valid, false);
    recordTimeline("independent_lock_evidence_gate_verified", {
      valid_3_of_4: goodLockCheck.valid,
      rejected_2_of_4: !badLockCheck.valid,
    });

    const dbSnapshots = await Promise.all(
      validatorIds.map((id) => workers.get(id)!.sendCommand("DUMP_SNAPSHOT")),
    );
    const snapshotHeights = dbSnapshots.map((s) => Number(s.block_count ?? 0));
    const snapshotHashes = new Set(dbSnapshots.map((s) => String(s.latest_hash ?? "")));
    assert.equal(dbSnapshots.length, 4, "Must capture DB snapshots for all 4 validators.");
    assert.equal(
      snapshotHeights.every((count) => count === 3),
      true,
      "All 4 validator DB snapshots must contain genesis + blocks 1 and 2.",
    );
    assert.equal(snapshotHashes.size, 1, "All 4 validator DB snapshots must agree on latest_hash.");
    recordTimeline("snapshot_artifact_consistency_verified", {
      validator_count: dbSnapshots.length,
      block_count: snapshotHeights[0],
      latest_hash: dbSnapshots[0].latest_hash,
    });

    writeFileSync(join(artifactDir, "db-snapshots.json"), JSON.stringify(dbSnapshots, null, 2), "utf8");
    writeFileSync(join(artifactDir, "timeline.json"), JSON.stringify(timeline, null, 2), "utf8");

    const distinctMajors = new Set(
      (pgPreflight?.instances ?? [])
        .map((info) => info.major_version)
        .filter((v): v is number => v !== null),
    );
    const singleMajor = distinctMajors.size === 1 ? Array.from(distinctMajors)[0] : null;
    const dbMode = pgPreflight
      ? pgPreflight.all_postgres_16
        ? "postgresql-16"
        : singleMajor !== null
          ? `postgresql-${singleMajor}-dryrun`
          : "postgresql-dryrun"
      : "sqlite-pg-compat";

    const summary = {
      phase: 6,
      passed: true,
      db_mode: dbMode,
      pg_all_postgres_16: pgPreflight?.all_postgres_16 ?? false,
      pg_instances: pgPreflight?.instances ?? [],
      mtls_verified: true,
      four_independent_os_processes: true,
      sigkill_recovery_byte_identical_zero_resign: true,
      independent_lock_evidence_gate: true,
      network_partition_and_catchup_sync: true,
      delayed_peer_ack_verified: true,
      duplicate_vote_sql_pk_rejected: true,
      db_connection_loss_rollback: true,
      concurrent_recovery_workers_safe: true,
      snapshot_artifact_consistency_verified: true,
      artifact_dir: artifactDir,
      disclaimer: DISCLAIMER,
    };
    writeFileSync(join(artifactDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");

    console.log("Phase 6 verification passed:");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await Promise.all(Array.from(workers.values()).map((w) => w.shutdown()));
    rmSync(workDir, { recursive: true, force: true });
  }
}

runPhase6Verification().catch((error) => {
  console.error("Phase 6 verification failed:", error);
  process.exit(1);
});
