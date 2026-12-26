import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSaltHex } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { selectRoundRobinProposer } from "./consensus-engine.ts";
import type { PrevoteMessage } from "./consensus-types.ts";
import { generateEd25519KeyPair, signCanonicalPayload } from "./crypto.ts";
import { GovernanceRegistryState } from "./governance.ts";
import { CertificateNode } from "./node.ts";
import { NonceStore } from "./nonce-store.ts";
import { InProcessPeerNetwork } from "./peer-transport.ts";
import { createGenesisBlock } from "./registry.ts";
import { JsonFileChainRepository } from "./repository.ts";
import type { CertificateHashInput, GenesisRegistry } from "./types.ts";

async function runPhase3Verification(): Promise<void> {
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
      network_id: "university-cert-net-phase3",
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
      "2026-12-26T03:00:00.000Z",
    );

    const network = new InProcessPeerNetwork();
    const nodes = new Map<string, CertificateNode>();

    for (const validatorId of validatorIds) {
      const chainPath = join(tmpdir(), `cert-phase3-${validatorId}-${runId}.json`);
      const noncePath = join(tmpdir(), `cert-phase3-nonce-${validatorId}-${runId}.json`);
      tempPaths.push(chainPath, noncePath);

      const governance = new GovernanceRegistryState(genesisRegistry);
      const blockchain = await CertificateBlockchain.initialize(
        new JsonFileChainRepository(chainPath),
        genesisBlock,
        governance,
      );
      const nonceStore = NonceStore.loadFromFile(noncePath);
      const transport = network.createTransport(validatorId);
      const node = new CertificateNode({
        validatorId,
        validatorPrivateKeyPem: validatorKeys[validatorId].privateKeyPem,
        validatorIds,
        blockchain,
        governance,
        nonceStore,
        transport,
      });
      network.registerNode(validatorId, node);
      nodes.set(validatorId, node);
    }

    const nowMs = Date.parse("2026-12-26T03:05:00.000Z");

    const cert1Payload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P3-0001",
      student_ref: "STU-3001",
      credential_type: "BSc",
      program: "Computer Science",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const proposer1Id = selectRoundRobinProposer(validatorIds, 1, 0);
    const proposer1 = nodes.get(proposer1Id)!;
    const tx1 = proposer1.getBlockchain().buildIssueTransaction({
      tx_id: "TX-P3-0001",
      timestamp: "2026-12-26T03:04:30.000Z",
      payload: cert1Payload,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    proposer1.submitTransaction(
      tx1,
      {
        tx_id: tx1.tx_id,
        signer_id: tx1.issuer_id,
        nonce: 1,
        timestamp: tx1.timestamp,
      },
      { nowMs },
    );
    await proposer1.proposeNextBlock("2026-12-26T03:04:31.000Z");

    const block1Hashes = new Set<string>();
    for (const id of validatorIds) {
      const node = nodes.get(id)!;
      assert.equal(node.getChainStatus().height, 1, `Node ${id} must finalize block 1 with 4/4 online.`);
      block1Hashes.add(node.getChainStatus().latest_hash);
      assert.ok(node.getQuorumCertificate(1), `Node ${id} must store QC for height 1.`);
    }
    assert.equal(block1Hashes.size, 1, "All 4 validators must agree on the exact same block 1 hash.");

    network.setNodeOnline("validator-3", false);

    const cert2Payload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P3-0002",
      student_ref: "STU-3002",
      credential_type: "MSc",
      program: "Distributed Systems",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const proposer2Id = selectRoundRobinProposer(validatorIds, 2, 0);
    const proposer2 = nodes.get(proposer2Id)!;
    const tx2 = proposer2.getBlockchain().buildIssueTransaction({
      tx_id: "TX-P3-0002",
      timestamp: "2026-12-26T03:04:40.000Z",
      payload: cert2Payload,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    proposer2.submitTransaction(
      tx2,
      {
        tx_id: tx2.tx_id,
        signer_id: tx2.issuer_id,
        nonce: 1,
        timestamp: tx2.timestamp,
      },
      { nowMs },
    );
    await proposer2.proposeNextBlock("2026-12-26T03:04:41.000Z");

    for (const id of ["validator-0", "validator-1", "validator-2"]) {
      assert.equal(nodes.get(id)!.getChainStatus().height, 2, `Online node ${id} must finalize block 2 with 3/4 quorum.`);
    }
    assert.equal(nodes.get("validator-3")!.getChainStatus().height, 1, "Offline validator-3 must remain at height 1.");

    network.setNodeOnline("validator-2", false);
    const proposer3Round0Id = selectRoundRobinProposer(validatorIds, 3, 0);
    assert.equal(proposer3Round0Id, "validator-3");
    assert.equal(nodes.get("validator-0")!.getChainStatus().height, 2);
    assert.equal(nodes.get("validator-1")!.getChainStatus().height, 2);

    const rc0 = await nodes.get("validator-0")!.triggerRoundTimeout("2026-12-26T03:04:50.000Z");
    const rc1 = await nodes.get("validator-1")!.triggerRoundTimeout("2026-12-26T03:04:50.000Z");
    assert.equal(
      nodes.get("validator-0")!.getChainStatus().round,
      0,
      "With only 2 validators online, round-change quorum must not trigger and chain must pause safely.",
    );
    assert.equal(nodes.get("validator-0")!.getChainStatus().height, 2);
    assert.equal(nodes.get("validator-1")!.getChainStatus().height, 2);

    network.setNodeOnline("validator-2", true);
    await nodes.get("validator-2")!.handleRoundChange(rc0);
    await nodes.get("validator-2")!.handleRoundChange(rc1);
    await nodes.get("validator-2")!.triggerRoundTimeout("2026-12-26T03:04:55.000Z");
    assert.equal(nodes.get("validator-0")!.getChainStatus().round, 1);
    assert.equal(nodes.get("validator-1")!.getChainStatus().round, 1);
    assert.equal(nodes.get("validator-2")!.getChainStatus().round, 1);

    const proposer3Round1Id = selectRoundRobinProposer(validatorIds, 3, 1);
    assert.equal(proposer3Round1Id, "validator-0");

    const equivocatingUnsigned = {
      height: 3,
      round: 1,
      stage: "PREVOTE" as const,
      validator_id: "validator-1",
      timestamp: "2026-12-26T03:04:56.000Z",
      block_hash: "fake-hash-a",
    };
    const equivVoteA: PrevoteMessage = {
      ...equivocatingUnsigned,
      signature_hex: signCanonicalPayload(equivocatingUnsigned, validatorKeys["validator-1"].privateKeyPem),
    };
    const equivocatingUnsignedB = {
      ...equivocatingUnsigned,
      block_hash: "fake-hash-b",
    };
    const equivVoteB: PrevoteMessage = {
      ...equivocatingUnsignedB,
      signature_hex: signCanonicalPayload(equivocatingUnsignedB, validatorKeys["validator-1"].privateKeyPem),
    };

    const validator0Engine = nodes.get("validator-0")!.getConsensusEngine();
    await validator0Engine.handlePrevote(equivVoteA);
    await assert.rejects(
      () => validator0Engine.handlePrevote(equivVoteB),
      /Equivocation detected/,
    );

    await nodes.get("validator-0")!.triggerRoundTimeout("2026-12-26T03:04:57.000Z");
    await nodes.get("validator-1")!.triggerRoundTimeout("2026-12-26T03:04:57.000Z");
    await nodes.get("validator-2")!.triggerRoundTimeout("2026-12-26T03:04:57.000Z");
    assert.equal(nodes.get("validator-0")!.getChainStatus().round, 2);

    const proposer3Round2Id = selectRoundRobinProposer(validatorIds, 3, 2);
    assert.equal(proposer3Round2Id, "validator-1");
    const cert3Payload: CertificateHashInput = {
      schema_version: "1.0.0",
      record_id: "CERT-P3-0003",
      student_ref: "STU-3003",
      credential_type: "PhD",
      program: "Cryptography",
      issue_date: "2026-12-26",
      issuer_id: "registrar-office",
      salt_hex: generateSaltHex(16),
    };
    const proposer3 = nodes.get(proposer3Round2Id)!;
    const tx3 = proposer3.getBlockchain().buildIssueTransaction({
      tx_id: "TX-P3-0003",
      timestamp: "2026-12-26T03:04:58.000Z",
      payload: cert3Payload,
      issuerPrivateKeyPem: issuerKey.privateKeyPem,
      approvers: [
        { approver_id: "dean-approver", privateKeyPem: approver1Key.privateKeyPem },
        { approver_id: "provost-approver", privateKeyPem: approver2Key.privateKeyPem },
      ],
    });
    proposer3.submitTransaction(
      tx3,
      {
        tx_id: tx3.tx_id,
        signer_id: tx3.issuer_id,
        nonce: 2,
        timestamp: tx3.timestamp,
      },
      { nowMs },
    );
    await proposer3.proposeNextBlock("2026-12-26T03:04:59.000Z");

    for (const id of ["validator-0", "validator-1", "validator-2"]) {
      assert.equal(nodes.get(id)!.getChainStatus().height, 3, `Node ${id} must finalize block 3 after RoundChange.`);
    }

    network.setNodeOnline("validator-3", true);
    const caughtUpBlocks = await nodes.get("validator-3")!.syncFromPeers();
    assert.equal(caughtUpBlocks, 2, "Rejoining validator-3 must catch up 2 missed blocks.");
    assert.equal(nodes.get("validator-3")!.getChainStatus().height, 3);
    assert.equal(
      nodes.get("validator-3")!.getChainStatus().latest_hash,
      nodes.get("validator-0")!.getChainStatus().latest_hash,
    );

    const cert2Verification = await nodes.get("validator-3")!.verifyCertificate(cert2Payload);
    const cert3Verification = await nodes.get("validator-3")!.verifyCertificate(cert3Payload);
    assert.equal(cert2Verification.status, "VALID");
    assert.equal(cert3Verification.status, "VALID");

    console.log("Phase 3 verification passed:");
    console.log(
      JSON.stringify(
        {
          four_of_four_finalized_height_1: true,
          three_of_four_quorum_height_2: true,
          two_offline_safe_pause: true,
          round_change_recovery_height_3: true,
          double_vote_equivocation_rejected: true,
          rejoined_validator_synced_blocks: caughtUpBlocks,
          rejoined_validator_final_height: nodes.get("validator-3")!.getChainStatus().height,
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

runPhase3Verification().catch((error) => {
  console.error("Phase 3 verification failed:", error);
  process.exit(1);
});
