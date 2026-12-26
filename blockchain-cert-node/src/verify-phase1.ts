import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateSaltHex, hashCertificatePayload } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { generateEd25519KeyPair } from "./crypto.ts";
import { createGenesisBlock } from "./registry.ts";
import { JsonFileChainRepository } from "./repository.ts";
import type { CertificateHashInput, GenesisRegistry } from "./types.ts";

async function runPhase1Verification(): Promise<void> {
  const storagePath = join(tmpdir(), `blockchain-cert-node-phase1-${Date.now()}.json`);

  try {
    const validatorKey = generateEd25519KeyPair();
    const issuerKey = generateEd25519KeyPair();
    const rogueIssuerKey = generateEd25519KeyPair();
    const approver1Key = generateEd25519KeyPair();
    const approver2Key = generateEd25519KeyPair();

    const registry: GenesisRegistry = {
      network_id: "university-cert-net-phase1",
      validator_public_keys: {
        "validator-1": validatorKey.publicKeyPem,
      },
      issuer_public_keys: {
        "registrar-office": issuerKey.publicKeyPem,
      },
      approver_public_keys: {
        "dean-approver": approver1Key.publicKeyPem,
        "provost-approver": approver2Key.publicKeyPem,
      },
      required_approvals: 2,
      revoked_key_ids: [],
    };

    const genesisBlock = createGenesisBlock(
      registry,
      "validator-1",
      validatorKey.privateKeyPem,
      "2026-12-26T00:00:00.000Z",
    );

    const repoBeforeRestart = new JsonFileChainRepository(storagePath);
    const chain = await CertificateBlockchain.initialize(repoBeforeRestart, genesisBlock);

    const saltHex = generateSaltHex(16);
    assert.equal(saltHex.length, 32, "Salt must be at least 16 bytes (32 hex chars).");

    const certificatePayload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-2026-0001",
      student_ref: "STU-98421",
      credential_type: "Bachelor of Science",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: saltHex,
    };

    const expectedCanonicalHash = hashCertificatePayload(certificatePayload);
    assert.equal(expectedCanonicalHash.length, 64, "SHA-256 hex digest must be 64 characters.");

    assert.throws(
      () =>
        hashCertificatePayload({
          ...certificatePayload,
          salt_hex: "deadbeef",
        }),
      /at least 16 bytes/,
    );

    const issued = await chain.issueCertificate(
      {
        tx_id: "TX-0001",
        timestamp: "2026-12-26T01:00:00.000Z",
        payload: certificatePayload,
        issuerPrivateKeyPem: issuerKey.privateKeyPem,
        approvers: [
          { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
          { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
        ],
      },
      "validator-1",
      validatorKey.privateKeyPem,
      "2026-12-26T01:00:01.000Z",
    );

    assert.equal(issued.block.index, 1);
    assert.equal(issued.block.previous_hash, genesisBlock.hash);
    assert.equal(issued.transaction.certificate_hash, expectedCanonicalHash);

    await assert.rejects(
      () =>
        chain.issueCertificate(
          {
            tx_id: "TX-UNAUTH-ISSUER",
            timestamp: "2026-12-26T01:01:00.000Z",
            payload: { ...certificatePayload, record_id: "CERT-2026-0002", salt_hex: generateSaltHex(16) },
            issuerPrivateKeyPem: rogueIssuerKey.privateKeyPem,
            approvers: [
              { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
              { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
            ],
          },
          "validator-1",
          validatorKey.privateKeyPem,
        ),
      /Invalid issuer signature/,
    );

    await assert.rejects(
      () =>
        chain.issueCertificate(
          {
            tx_id: "TX-SINGLE-APPROVAL",
            timestamp: "2026-12-26T01:02:00.000Z",
            payload: { ...certificatePayload, record_id: "CERT-2026-0003", salt_hex: generateSaltHex(16) },
            issuerPrivateKeyPem: issuerKey.privateKeyPem,
            approvers: [
              { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
            ],
          },
          "validator-1",
          validatorKey.privateKeyPem,
        ),
      /Dual approval requires at least 2/,
    );

    const repoAfterRestart = new JsonFileChainRepository(storagePath);
    const reloadedChain = await CertificateBlockchain.load(repoAfterRestart);
    assert.equal(reloadedChain.getBlocks().length, 2, "Reloaded chain must contain genesis + block 1.");

    const reloadedRecord = await repoAfterRestart.getCertificateRecord(certificatePayload.record_id);
    assert.ok(reloadedRecord, "Persisted certificate record must survive node restart.");

    const validVerification = await reloadedChain.verifyCertificate(reloadedRecord.payload);
    assert.equal(validVerification.status, "VALID");
    assert.equal(validVerification.computed_hash, expectedCanonicalHash);
    assert.equal(validVerification.on_chain_hash, expectedCanonicalHash);

    const mutatedFieldPayload: CertificateHashInput = {
      ...reloadedRecord.payload,
      program: "Electrical Engineering",
    };
    const fieldTamperResult = await reloadedChain.verifyCertificate(mutatedFieldPayload);
    assert.equal(fieldTamperResult.status, "TAMPERED");

    const mutatedSaltPayload: CertificateHashInput = {
      ...reloadedRecord.payload,
      salt_hex: generateSaltHex(16),
    };
    const saltTamperResult = await reloadedChain.verifyCertificate(mutatedSaltPayload);
    assert.equal(saltTamperResult.status, "TAMPERED");

    console.log("Phase 1 verification passed:");
    console.log(
      JSON.stringify(
        {
          genesis_hash: genesisBlock.hash,
          block_1_hash: issued.block.hash,
          certificate_hash: expectedCanonicalHash,
          reloaded_block_count: reloadedChain.getBlocks().length,
          valid_check: validVerification.status,
          field_tamper_check: fieldTamperResult.status,
          salt_tamper_check: saltTamperResult.status,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(storagePath, { force: true });
  }
}

runPhase1Verification().catch((error) => {
  console.error("Phase 1 verification failed:", error);
  process.exit(1);
});
