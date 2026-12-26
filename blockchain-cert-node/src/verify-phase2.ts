import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSaltHex } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { ConsensusRoundGuard, hasQuorum, POA_QUORUM_SIZE, POA_VALIDATOR_COUNT } from "./consensus-types.ts";
import { generateEd25519KeyPair } from "./crypto.ts";
import { GovernanceRegistryState, signGovernanceProposal } from "./governance.ts";
import { NonceStore } from "./nonce-store.ts";
import { createGenesisBlock } from "./registry.ts";
import { JsonFileChainRepository } from "./repository.ts";
import type { CertificateHashInput, GenesisRegistry } from "./types.ts";
import {
  assertCleanSigningInput,
  assertTrustedSigningOrigin,
  buildSigningPageCspHeader,
  exportPublicKeyJwk,
  exportPublicKeySpkiBase64,
  generateNonExtractableEcdsaKeyPair,
  importPublicKeyFromJwk,
  importPublicKeyFromSpkiBase64,
  signCanonicalPayloadEcdsa,
  SIGNING_PAGE_SECURITY_CHECKLIST,
  verifyCanonicalSignatureEcdsa,
} from "./webcrypto-client.ts";

async function runPhase2Verification(): Promise<void> {
  const chainPath = join(tmpdir(), `blockchain-cert-node-phase2-chain-${Date.now()}.json`);
  const noncePath = join(tmpdir(), `blockchain-cert-node-phase2-nonces-${Date.now()}.json`);

  try {
    const ecdsaKeyPair = await generateNonExtractableEcdsaKeyPair();
    assert.equal(ecdsaKeyPair.privateKey.extractable, false, "ECDSA private key must be non-extractable.");
    await assert.rejects(
      () => globalThis.crypto.subtle.exportKey("pkcs8", ecdsaKeyPair.privateKey),
    );

    const spkiBase64 = await exportPublicKeySpkiBase64(ecdsaKeyPair.publicKey);
    const jwk = await exportPublicKeyJwk(ecdsaKeyPair.publicKey);
    const reimportedSpki = await importPublicKeyFromSpkiBase64(spkiBase64);
    const reimportedJwk = await importPublicKeyFromJwk(jwk);

    const clientPayload = {
      record_id: "CERT-2026-1001",
      program: "Computer Science",
      nonce: 1,
    };
    const ecdsaSigHex = await signCanonicalPayloadEcdsa(clientPayload, ecdsaKeyPair.privateKey);
    assert.equal(
      await verifyCanonicalSignatureEcdsa(clientPayload, ecdsaSigHex, reimportedSpki),
      true,
      "SPKI-imported ECDSA public key must verify canonical signature.",
    );
    assert.equal(
      await verifyCanonicalSignatureEcdsa(clientPayload, ecdsaSigHex, reimportedJwk),
      true,
      "JWK-imported ECDSA public key must verify canonical signature.",
    );
    assert.equal(
      await verifyCanonicalSignatureEcdsa({ ...clientPayload, program: "Tampered" }, ecdsaSigHex, reimportedSpki),
      false,
      "Mutated payload must fail ECDSA verification.",
    );

    const cspHeader = buildSigningPageCspHeader({
      allowedOrigins: ["https://sign.university.edu"],
      connectSrc: ["https://node1.university.edu"],
      scriptNonce: "nonce1234567890abcdef",
    });
    assert.ok(cspHeader.includes("default-src 'none'"));
    assert.ok(cspHeader.includes("frame-ancestors 'none'"));
    assert.throws(
      () =>
        buildSigningPageCspHeader({
          allowedOrigins: ["https://sign.university.edu"],
          connectSrc: ["http://insecure.university.edu"],
        }),
      /strict https:\/\//,
    );
    assert.throws(
      () =>
        buildSigningPageCspHeader({
          allowedOrigins: ["https://sign.university.edu"],
          connectSrc: ["https://node1.university.edu"],
          scriptNonce: "bad;script-src *",
        }),
      /Invalid CSP scriptNonce/,
    );
    assert.ok(SIGNING_PAGE_SECURITY_CHECKLIST.length >= 4);
    assertTrustedSigningOrigin("https://sign.university.edu", ["https://sign.university.edu"]);
    assert.throws(
      () => assertTrustedSigningOrigin("https://evil.example", ["https://sign.university.edu"]),
      /Untrusted signing origin/,
    );
    assertCleanSigningInput("Bachelor of Science in Computer Science", "program");
    assert.throws(
      () => assertCleanSigningInput("<script>alert(1)</script>", "program"),
      /angle-bracket markup/,
    );

    const validatorKey = generateEd25519KeyPair();
    const issuerKey = generateEd25519KeyPair();
    const backupIssuerKey = generateEd25519KeyPair();
    const recoveredIssuerKey = generateEd25519KeyPair();
    const approver1Key = generateEd25519KeyPair();
    const approver2Key = generateEd25519KeyPair();

    const genesisRegistry: GenesisRegistry = {
      network_id: "university-cert-net-phase2",
      validator_public_keys: { "validator-1": validatorKey.publicKeyPem },
      issuer_public_keys: { "registrar-office": issuerKey.publicKeyPem },
      approver_public_keys: {
        "dean-approver": approver1Key.publicKeyPem,
        "provost-approver": approver2Key.publicKeyPem,
      },
      required_approvals: 2,
      revoked_key_ids: [],
    };

    const governance = new GovernanceRegistryState(genesisRegistry);

    const singleApprovalProposal = signGovernanceProposal(
      {
        request_id: "GOV-001",
        action: "REGISTER_KEY",
        role: "ISSUER",
        key_id: "registrar-backup",
        public_key_pem: backupIssuerKey.publicKeyPem,
        reason: "Add backup registrar issuer",
        requested_at: "2026-12-26T02:00:00.000Z",
      },
      [{ approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem }],
    );
    assert.throws(() => governance.applyProposal(singleApprovalProposal), /Dual approval requires at least 2/);

    const duplicateApproverProposal = signGovernanceProposal(
      {
        request_id: "GOV-002",
        action: "REGISTER_KEY",
        role: "ISSUER",
        key_id: "registrar-backup",
        public_key_pem: backupIssuerKey.publicKeyPem,
        reason: "Duplicate approver attempt",
        requested_at: "2026-12-26T02:01:00.000Z",
      },
      [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
      ],
    );
    assert.throws(() => governance.applyProposal(duplicateApproverProposal), /Duplicate governance approval/);

    const validRegisterProposal = signGovernanceProposal(
      {
        request_id: "GOV-003",
        action: "REGISTER_KEY",
        role: "ISSUER",
        key_id: "registrar-backup",
        public_key_pem: backupIssuerKey.publicKeyPem,
        reason: "Dual-approved backup registrar key",
        requested_at: "2026-12-26T02:02:00.000Z",
      },
      [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    );
    governance.applyProposal(validRegisterProposal);
    assert.equal(governance.isKeyActive("ISSUER", "registrar-backup"), true);

    const genesisBlock = createGenesisBlock(
      governance.getRegistrySnapshot(),
      "validator-1",
      validatorKey.privateKeyPem,
      "2026-12-26T02:03:00.000Z",
    );
    const chain = await CertificateBlockchain.initialize(
      new JsonFileChainRepository(chainPath),
      genesisBlock,
      governance,
    );

    const revokeProposal = signGovernanceProposal(
      {
        request_id: "GOV-004",
        action: "REVOKE_KEY",
        role: "ISSUER",
        key_id: "registrar-office",
        reason: "Suspected key compromise",
        requested_at: "2026-12-26T02:04:00.000Z",
      },
      [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    );
    governance.applyProposal(revokeProposal);
    assert.equal(governance.isKeyRevoked("registrar-office"), true);

    const revokedPayload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-2026-REVOKED-KEY",
      student_ref: "STU-111",
      credential_type: "BSc",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    await assert.rejects(
      () =>
        chain.issueCertificate(
          {
            tx_id: "TX-REVOKED-KEY",
            timestamp: "2026-12-26T02:05:00.000Z",
            payload: revokedPayload,
            issuerPrivateKeyPem: issuerKey.privateKeyPem,
            approvers: [
              { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
              { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
            ],
          },
          "validator-1",
          validatorKey.privateKeyPem,
        ),
      /Issuer key "registrar-office" is revoked/,
    );

    const recoverProposal = signGovernanceProposal(
      {
        request_id: "GOV-005",
        action: "RECOVER_KEY",
        role: "ISSUER",
        key_id: "registrar-office-v2",
        replaced_key_id: "registrar-office",
        public_key_pem: recoveredIssuerKey.publicKeyPem,
        reason: "Lost-key recovery rotation",
        requested_at: "2026-12-26T02:06:00.000Z",
      },
      [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    );
    governance.applyProposal(recoverProposal);
    assert.equal(governance.isKeyRevoked("registrar-office"), true);
    assert.equal(governance.isKeyActive("ISSUER", "registrar-office-v2"), true);

    const nowMs = Date.parse("2026-12-26T02:10:00.000Z");
    const nonceStore = NonceStore.loadFromFile(noncePath);
    nonceStore.commit(
      {
        tx_id: "TX-NONCE-1",
        signer_id: "registrar-office-v2",
        nonce: 1,
        timestamp: "2026-12-26T02:09:30.000Z",
      },
      { nowMs },
    );
    assert.throws(
      () =>
        nonceStore.commit(
          {
            tx_id: "TX-NONCE-1-DUP",
            signer_id: "registrar-office-v2",
            nonce: 1,
            timestamp: "2026-12-26T02:09:40.000Z",
          },
          { nowMs },
        ),
      /Replayed nonce/,
    );
    assert.throws(
      () =>
        nonceStore.commit(
          {
            tx_id: "TX-NONCE-1",
            signer_id: "registrar-office-v2",
            nonce: 2,
            timestamp: "2026-12-26T02:09:40.000Z",
          },
          { nowMs },
        ),
      /Duplicate or replayed tx_id/,
    );
    assert.throws(
      () =>
        nonceStore.commit(
          {
            tx_id: "TX-NONCE-GAP",
            signer_id: "registrar-office-v2",
            nonce: 3,
            timestamp: "2026-12-26T02:09:45.000Z",
          },
          { nowMs },
        ),
      /Out-of-order nonce/,
    );
    assert.throws(
      () =>
        nonceStore.commit(
          {
            tx_id: "TX-EXPIRED",
            signer_id: "registrar-office-v2",
            nonce: 2,
            timestamp: "2026-12-26T01:00:00.000Z",
          },
          { nowMs },
        ),
      /Expired transaction timestamp/,
    );

    const reloadedNonceStore = NonceStore.loadFromFile(noncePath);
    assert.equal(reloadedNonceStore.getLastNonce("registrar-office-v2"), 1);
    assert.equal(reloadedNonceStore.hasSeenTxId("TX-NONCE-1"), true);

    const roundGuard = new ConsensusRoundGuard();
    assert.equal(POA_VALIDATOR_COUNT, 4);
    assert.equal(POA_QUORUM_SIZE, 3);
    assert.equal(hasQuorum(3, 4), true);
    assert.equal(hasQuorum(2, 4), false);
    roundGuard.recordVote(1, 0, "PREVOTE", "validator-1", "blockhash-a");
    assert.throws(
      () => roundGuard.recordVote(1, 0, "PREVOTE", "validator-1", "blockhash-b"),
      /Equivocation detected/,
    );

    console.log("Phase 2 verification passed:");
    console.log(
      JSON.stringify(
        {
          webcrypto_ecdsa_non_extractable: true,
          csp_header_enforced: true,
          dual_approval_governance: true,
          revoked_key_blocked_immediately: true,
          lost_key_recovery_rotated: true,
          nonce_replay_and_reload_verified: true,
          consensus_round_guard_verified: true,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(chainPath, { force: true });
    rmSync(noncePath, { force: true });
  }
}

runPhase2Verification().catch((error) => {
  console.error("Phase 2 verification failed:", error);
  process.exit(1);
});
