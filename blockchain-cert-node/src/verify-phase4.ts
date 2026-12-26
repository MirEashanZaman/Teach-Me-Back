import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportEncryptedBackup, restoreEncryptedBackup } from "./backup.ts";
import { generateSaltHex } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { CheckpointService, verifyCheckpointAgainstChain } from "./checkpoint.ts";
import { selectRoundRobinProposer } from "./consensus-engine.ts";
import { generateEd25519KeyPair } from "./crypto.ts";
import { GovernanceRegistryState } from "./governance.ts";
import { CertificateNode } from "./node.ts";
import { NonceStore } from "./nonce-store.ts";
import { InProcessPeerNetwork } from "./peer-transport.ts";
import { PostgresChainRepository, type SqlPool, type SqlPoolClient, type SqlQueryResult } from "./postgres-repository.ts";
import { createGenesisBlock } from "./registry.ts";
import { JsonFileChainRepository } from "./repository.ts";
import type { CertificateHashInput, CertificateRecord, GenesisRegistry } from "./types.ts";

function createTransactionalMockPool(failOnTxInsert: boolean): {
  pool: SqlPool;
  sqlLog: string[];
  released: number;
} {
  const sqlLog: string[] = [];
  let released = 0;

  const client: SqlPoolClient = {
    async query<Row = Record<string, unknown>>(sql: string): Promise<SqlQueryResult<Row>> {
      sqlLog.push(sql.split(" ")[0]);
      if (failOnTxInsert && sql.includes("INSERT INTO transactions")) {
        throw new Error("Simulated transaction write failure");
      }
      return { rows: [] };
    },
    release() {
      released += 1;
    },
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

  return {
    pool,
    sqlLog,
    get released() {
      return released;
    },
  };
}

async function runPhase4Verification(): Promise<void> {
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
      network_id: "university-cert-net-phase4",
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
      "2026-12-26T04:00:00.000Z",
    );

    const network = new InProcessPeerNetwork();
    const nodes = new Map<string, CertificateNode>();
    const noncesByValidator = new Map<string, NonceStore>();
    const govByValidator = new Map<string, GovernanceRegistryState>();

    for (const validatorId of validatorIds) {
      const chainPath = join(tmpdir(), `cert-phase4-${validatorId}-${runId}.json`);
      const noncePath = join(tmpdir(), `cert-phase4-nonce-${validatorId}-${runId}.json`);
      tempPaths.push(chainPath, noncePath);

      const governance = new GovernanceRegistryState(genesisRegistry);
      const nonceStore = NonceStore.loadFromFile(noncePath);
      const blockchain = await CertificateBlockchain.initialize(
        new JsonFileChainRepository(chainPath),
        genesisBlock,
        governance,
        nonceStore,
      );
      const node = new CertificateNode({
        validatorId,
        validatorPrivateKeyPem: validatorKeys[validatorId].privateKeyPem,
        validatorIds,
        blockchain,
        governance,
        nonceStore,
        transport: network.createTransport(validatorId),
      });
      network.registerNode(validatorId, node);
      nodes.set(validatorId, node);
      noncesByValidator.set(validatorId, nonceStore);
      govByValidator.set(validatorId, governance);
    }

    const nowMs = Date.parse("2026-12-26T04:05:00.000Z");

    const originalCert: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-2026-5001",
      student_ref: "STU-5001",
      credential_type: "Bachelor of Science",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };

    const proposer1Id = selectRoundRobinProposer(validatorIds, 1, 0);
    const proposer1 = nodes.get(proposer1Id)!;
    const tx1 = proposer1.getBlockchain().buildIssueTransaction({
      tx_id: "TX-P4-0001",
      timestamp: "2026-12-26T04:04:30.000Z",
      payload: originalCert,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    proposer1.submitTransaction(
      tx1,
      { tx_id: tx1.tx_id, signer_id: tx1.issuer_id, nonce: 1, timestamp: tx1.timestamp },
      { nowMs },
    );
    await proposer1.proposeNextBlock("2026-12-26T04:04:31.000Z");

    const primaryNode = nodes.get("validator-0")!;
    assert.equal(primaryNode.getChainStatus().height, 1);

    const checkpointLogPath = join(tmpdir(), `cert-phase4-checkpoints-${runId}.jsonl`);
    const backupFilePath = join(tmpdir(), `cert-phase4-backup-${runId}.enc.json`);
    const restoredRepoPath = join(tmpdir(), `cert-phase4-restored-${runId}.json`);
    const restoredNoncePath = join(tmpdir(), `cert-phase4-restored-nonce-${runId}.json`);
    tempPaths.push(checkpointLogPath, backupFilePath, restoredRepoPath, restoredNoncePath);

    const checkpointService = new CheckpointService();
    const block1 = primaryNode.getBlockchain().getLatestBlock();
    const checkpoint1 = checkpointService.createSignedCheckpoint(
      block1,
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      "2026-12-26T04:04:35.000Z",
    );
    checkpointService.appendCheckpointToLog(checkpointLogPath, checkpoint1);
    const loggedCheckpoints = checkpointService.readCheckpointsFromLog(checkpointLogPath);
    assert.equal(loggedCheckpoints.length, 1);
    assert.equal(loggedCheckpoints[0].block_hash, block1.hash);

    const certRecord1: CertificateRecord = {
      record_id: originalCert.record_id,
      certificate_hash: tx1.certificate_hash,
      payload: originalCert,
      block_index: block1.index,
      tx_id: tx1.tx_id,
      issued_at: tx1.timestamp,
    };

    const passphrase = "campus-vault-backup-passphrase-2026";
    const encryptedEnvelope = exportEncryptedBackup(
      {
        version: "1.0.0",
        exported_at: "2026-12-26T04:04:40.000Z",
        blocks: primaryNode.getBlockchain().getBlocks(),
        certificates: [certRecord1],
        revocations: [],
        governance_registry: govByValidator.get("validator-0")!.getRegistrySnapshot(),
        governance_history: govByValidator.get("validator-0")!.getHistory(),
        nonce_snapshot: noncesByValidator.get(proposer1Id)!.exportSnapshot(),
        latest_checkpoint: checkpoint1,
      },
      passphrase,
      backupFilePath,
    );

    const restoredRepo = new JsonFileChainRepository(restoredRepoPath);
    const restored = await restoreEncryptedBackup(
      backupFilePath,
      passphrase,
      restoredRepo,
      loggedCheckpoints[0],
      restoredNoncePath,
    );

    assert.equal(restored.blockchain.getBlocks().length, 2);
    const cpCheck = verifyCheckpointAgainstChain(
      loggedCheckpoints[0],
      restored.blockchain,
      restored.governance,
    );
    assert.equal(cpCheck.valid, true);

    const validStudentCheck = await restored.blockchain.verifyCertificate(originalCert);
    assert.equal(validStudentCheck.status, "VALID");

    const mutatedStudentCert: CertificateHashInput = {
      ...originalCert,
      program: "Computer Sciencf",
    };
    const tamperedStudentCheck = await restored.blockchain.verifyCertificate(mutatedStudentCert);
    assert.equal(tamperedStudentCheck.status, "TAMPERED");

    await restored.blockchain.revokeCertificate(
      "TX-P4-REVOKE-1",
      originalCert.record_id,
      tx1.certificate_hash,
      "registrar-office",
      issuerKey.privateKeyPem,
      [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
      "Correction issued due to student name spelling fix",
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      "2026-12-26T04:05:00.000Z",
    );

    const replacementCert: CertificateHashInput = {
      ...originalCert,
      record_id: "CERT-2026-5001-R1",
      student_ref: "STU-5001-CORRECTED",
      salt_hex: generateSaltHex(16),
    };
    await restored.blockchain.issueCertificate(
      {
        tx_id: "TX-P4-REPLACE-1",
        timestamp: "2026-12-26T04:05:05.000Z",
        payload: replacementCert,
        issuerPrivateKeyPem: issuerKey.privateKeyPem,
        approvers: [
          { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
          { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
        ],
      },
      "validator-0",
      validatorKeys["validator-0"].privateKeyPem,
      "2026-12-26T04:05:06.000Z",
    );

    const oldStatus = await restored.blockchain.verifyCertificate(originalCert);
    const replacementStatus = await restored.blockchain.verifyCertificate(replacementCert);
    assert.equal(oldStatus.status, "REVOKED");
    assert.equal(replacementStatus.status, "VALID");

    const wrongPassRepo = new JsonFileChainRepository(join(tmpdir(), `cert-phase4-wrongpass-${runId}.json`));
    await assert.rejects(
      () => restoreEncryptedBackup(backupFilePath, "wrong-passphrase-1234", wrongPassRepo),
      /wrong passphrase or corrupted ciphertext/,
    );

    const corruptedEnvelope = {
      ...encryptedEnvelope,
      ciphertext_hex:
        (encryptedEnvelope.ciphertext_hex.startsWith("00") ? "ff" : "00") +
        encryptedEnvelope.ciphertext_hex.slice(2),
    };
    const corruptRepo = new JsonFileChainRepository(join(tmpdir(), `cert-phase4-corrupt-${runId}.json`));
    await assert.rejects(
      () => restoreEncryptedBackup(corruptedEnvelope, passphrase, corruptRepo),
      /wrong passphrase or corrupted ciphertext/,
    );

    const okMock = createTransactionalMockPool(false);
    const pgRepoOk = new PostgresChainRepository(okMock.pool);
    await pgRepoOk.appendBlock(block1);
    assert.equal(okMock.sqlLog[0], "BEGIN");
    assert.equal(okMock.sqlLog[okMock.sqlLog.length - 1], "COMMIT");
    assert.equal(okMock.released, 1);

    const failMock = createTransactionalMockPool(true);
    const pgRepoFail = new PostgresChainRepository(failMock.pool);
    await assert.rejects(() => pgRepoFail.appendBlock(block1), /Simulated transaction write failure/);
    assert.equal(failMock.sqlLog[0], "BEGIN");
    assert.equal(failMock.sqlLog[failMock.sqlLog.length - 1], "ROLLBACK");
    assert.equal(failMock.released, 1);

    console.log("Phase 4 verification passed:");
    console.log(
      JSON.stringify(
        {
          four_validator_issue_and_checkpoint: true,
          encrypted_backup_and_wipe_restore: true,
          checkpoint_alignment_after_restore: cpCheck.valid,
          student_bundle_valid: validStudentCheck.status,
          student_bundle_mutated: tamperedStudentCheck.status,
          revoked_old_certificate: oldStatus.status,
          replacement_certificate: replacementStatus.status,
          wrong_passphrase_rejected: true,
          corrupted_ciphertext_rejected: true,
          postgres_tx_commit_and_rollback_verified: true,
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

runPhase4Verification().catch((error) => {
  console.error("Phase 4 verification failed:", error);
  process.exit(1);
});
