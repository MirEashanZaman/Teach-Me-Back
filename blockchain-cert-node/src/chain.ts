import { hashBlockBody, hashCertificatePayload } from "./canonical.ts";
import { signCanonicalPayload } from "./crypto.ts";
import {
  extractBlockHeaderBody,
  GENESIS_PREVIOUS_HASH,
  verifyTransactionAuthority,
  verifyValidatorAuthority,
  type KeyRevocationHook,
} from "./registry.ts";
import type {
  ApprovalSignature,
  Block,
  BlockHeaderBody,
  CertificateHashInput,
  CertificateRecord,
  ChainRepository,
  ChainValidationResult,
  GenesisRegistry,
  RevocationRecord,
  Transaction,
  TransactionBody,
  VerificationResult,
} from "./types.ts";

export interface SignedTransactionInput {
  tx_id: string;
  timestamp: string;
  payload: CertificateHashInput;
  issuerPrivateKeyPem: string;
  approvers: Array<{ approver_id: string; privateKeyPem: string }>;
}

export class CertificateBlockchain {
  private readonly repository: ChainRepository;
  private readonly revocationHook?: KeyRevocationHook;
  private blocks: Block[];
  private registry: GenesisRegistry;

  private constructor(
    repository: ChainRepository,
    blocks: Block[],
    registry: GenesisRegistry,
    revocationHook?: KeyRevocationHook,
  ) {
    this.repository = repository;
    this.blocks = blocks;
    this.registry = registry;
    this.revocationHook = revocationHook;
  }

  static async initialize(
    repository: ChainRepository,
    genesisBlock: Block,
    revocationHook?: KeyRevocationHook,
  ): Promise<CertificateBlockchain> {
    const existing = await repository.getBlocks();
    if (existing.length > 0) {
      throw new Error("Repository already contains blocks; use CertificateBlockchain.load instead.");
    }
    if (!genesisBlock.genesis_registry) {
      throw new Error("Genesis block must embed genesis_registry.");
    }
    const expectedHash = hashBlockBody(extractBlockHeaderBody(genesisBlock));
    if (genesisBlock.index !== 0 || genesisBlock.previous_hash !== GENESIS_PREVIOUS_HASH || genesisBlock.hash !== expectedHash) {
      throw new Error("Genesis block failed structural or hash integrity checks.");
    }
    const validatorCheck = verifyValidatorAuthority(
      genesisBlock.genesis_registry,
      genesisBlock.validator_id,
      extractBlockHeaderBody(genesisBlock),
      genesisBlock.validator_signature,
      revocationHook,
    );
    if (!validatorCheck.authorized) {
      throw new Error(validatorCheck.reason ?? "Genesis validator signature invalid.");
    }

    await repository.appendBlock(genesisBlock);
    return new CertificateBlockchain(
      repository,
      [genesisBlock],
      genesisBlock.genesis_registry,
      revocationHook,
    );
  }

  static async load(
    repository: ChainRepository,
    revocationHook?: KeyRevocationHook,
  ): Promise<CertificateBlockchain> {
    const blocks = await repository.getBlocks();
    if (blocks.length === 0) {
      throw new Error("No persisted chain found in repository.");
    }
    const genesis = blocks[0];
    if (!genesis.genesis_registry) {
      throw new Error("Persisted genesis block is missing genesis_registry.");
    }
    const chain = new CertificateBlockchain(
      repository,
      blocks,
      genesis.genesis_registry,
      revocationHook,
    );
    const validation = chain.validateChain();
    if (!validation.valid) {
      throw new Error(`Persisted chain failed integrity validation: ${validation.reasons.join(" ")}`);
    }
    return chain;
  }

  getBlocks(): Block[] {
    return this.blocks.slice();
  }

  getLatestBlock(): Block {
    return this.blocks[this.blocks.length - 1];
  }

  getRegistry(): GenesisRegistry {
    return this.registry;
  }

  buildIssueTransaction(input: SignedTransactionInput): Transaction {
    const certificateHash = hashCertificatePayload(input.payload);
    const body: TransactionBody = {
      tx_id: input.tx_id,
      tx_type: "ISSUE_CERTIFICATE",
      timestamp: input.timestamp,
      record_id: input.payload.record_id,
      certificate_hash: certificateHash,
      issuer_id: input.payload.issuer_id,
    };
    const issuer_signature = signCanonicalPayload(body, input.issuerPrivateKeyPem);
    const approvals: ApprovalSignature[] = input.approvers.map((approver) => ({
      approver_id: approver.approver_id,
      signature_hex: signCanonicalPayload(body, approver.privateKeyPem),
    }));

    return {
      ...body,
      issuer_signature,
      approvals,
    };
  }

  createSignedBlock(
    transactions: Transaction[],
    validatorId: string,
    validatorPrivateKeyPem: string,
    timestamp: string = new Date().toISOString(),
  ): Block {
    const previous = this.getLatestBlock();
    const headerBody: BlockHeaderBody = {
      index: previous.index + 1,
      timestamp,
      previous_hash: previous.hash,
      validator_id: validatorId,
      transactions,
    };
    const validator_signature = signCanonicalPayload(headerBody, validatorPrivateKeyPem);
    const hash = hashBlockBody(headerBody);

    return {
      ...headerBody,
      validator_signature,
      hash,
    };
  }

  async appendBlock(block: Block): Promise<void> {
    const previous = this.getLatestBlock();
    if (block.index !== previous.index + 1) {
      throw new Error(`Invalid block index: expected ${previous.index + 1}, received ${block.index}.`);
    }
    if (block.previous_hash !== previous.hash) {
      throw new Error("Invalid previous_hash linkage.");
    }
    const expectedHash = hashBlockBody(extractBlockHeaderBody(block));
    if (block.hash !== expectedHash) {
      throw new Error("Block hash mismatch.");
    }

    const validatorCheck = verifyValidatorAuthority(
      this.registry,
      block.validator_id,
      extractBlockHeaderBody(block),
      block.validator_signature,
      this.revocationHook,
    );
    if (!validatorCheck.authorized) {
      throw new Error(validatorCheck.reason ?? "Unauthorized block validator.");
    }

    for (const tx of block.transactions) {
      const txAuth = verifyTransactionAuthority(this.registry, tx, this.revocationHook);
      if (!txAuth.authorized) {
        throw new Error(txAuth.reason ?? `Unauthorized transaction "${tx.tx_id}".`);
      }
    }

    await this.repository.appendBlock(block);
    this.blocks.push(block);
  }

  async issueCertificate(
    input: SignedTransactionInput,
    validatorId: string,
    validatorPrivateKeyPem: string,
    blockTimestamp: string = new Date().toISOString(),
  ): Promise<{ block: Block; transaction: Transaction; record: CertificateRecord }> {
    const transaction = this.buildIssueTransaction(input);
    const block = this.createSignedBlock(
      [transaction],
      validatorId,
      validatorPrivateKeyPem,
      blockTimestamp,
    );
    await this.appendBlock(block);

    const record: CertificateRecord = {
      record_id: input.payload.record_id,
      certificate_hash: transaction.certificate_hash,
      payload: input.payload,
      block_index: block.index,
      tx_id: transaction.tx_id,
      issued_at: transaction.timestamp,
    };
    await this.repository.saveCertificateRecord(record);

    return { block, transaction, record };
  }

  async revokeCertificate(
    txId: string,
    recordId: string,
    certificateHash: string,
    issuerId: string,
    issuerPrivateKeyPem: string,
    approvers: Array<{ approver_id: string; privateKeyPem: string }>,
    reason: string,
    validatorId: string,
    validatorPrivateKeyPem: string,
    timestamp: string = new Date().toISOString(),
  ): Promise<{ block: Block; record: RevocationRecord }> {
    const body: TransactionBody = {
      tx_id: txId,
      tx_type: "REVOKE_CERTIFICATE",
      timestamp,
      record_id: recordId,
      certificate_hash: certificateHash,
      issuer_id: issuerId,
      revocation_reason: reason,
    };
    const transaction: Transaction = {
      ...body,
      issuer_signature: signCanonicalPayload(body, issuerPrivateKeyPem),
      approvals: approvers.map((approver) => ({
        approver_id: approver.approver_id,
        signature_hex: signCanonicalPayload(body, approver.privateKeyPem),
      })),
    };
    const block = this.createSignedBlock([transaction], validatorId, validatorPrivateKeyPem, timestamp);
    await this.appendBlock(block);

    const record: RevocationRecord = {
      record_id: recordId,
      certificate_hash: certificateHash,
      revoked_by: issuerId,
      reason,
      block_index: block.index,
      tx_id: txId,
      revoked_at: timestamp,
    };
    await this.repository.saveRevocationRecord(record);

    return { block, record };
  }

  validateChain(): ChainValidationResult {
    const reasons: string[] = [];
    if (this.blocks.length === 0) {
      return { valid: false, reasons: ["Chain is empty."] };
    }

    const genesis = this.blocks[0];
    if (genesis.index !== 0 || genesis.previous_hash !== GENESIS_PREVIOUS_HASH) {
      reasons.push("Genesis block has invalid index or previous_hash.");
    }
    if (!genesis.genesis_registry) {
      reasons.push("Genesis block is missing genesis_registry.");
      return { valid: false, reasons };
    }

    for (let i = 0; i < this.blocks.length; i += 1) {
      const block = this.blocks[i];
      if (block.index !== i) {
        reasons.push(`Block at position ${i} has mismatched index ${block.index}.`);
      }
      if (i > 0 && block.previous_hash !== this.blocks[i - 1].hash) {
        reasons.push(`Block ${block.index} previous_hash does not match block ${i - 1} hash.`);
      }
      const recomputedHash = hashBlockBody(extractBlockHeaderBody(block));
      if (block.hash !== recomputedHash) {
        reasons.push(`Block ${block.index} hash does not match canonical block digest.`);
      }
      const validatorCheck = verifyValidatorAuthority(
        genesis.genesis_registry,
        block.validator_id,
        extractBlockHeaderBody(block),
        block.validator_signature,
        this.revocationHook,
      );
      if (!validatorCheck.authorized) {
        reasons.push(`Block ${block.index}: ${validatorCheck.reason ?? "Invalid validator."}`);
      }
      for (const tx of block.transactions) {
        const txCheck = verifyTransactionAuthority(
          genesis.genesis_registry,
          tx,
          this.revocationHook,
        );
        if (!txCheck.authorized) {
          reasons.push(`Block ${block.index} tx ${tx.tx_id}: ${txCheck.reason ?? "Invalid transaction."}`);
        }
      }
    }

    return { valid: reasons.length === 0, reasons };
  }

  async verifyCertificate(offChainPayload: CertificateHashInput): Promise<VerificationResult> {
    const chainValidation = this.validateChain();
    if (!chainValidation.valid) {
      return {
        status: "INVALID",
        record_id: offChainPayload.record_id,
        computed_hash: null,
        on_chain_hash: null,
        block_index: null,
        tx_id: null,
        reasons: chainValidation.reasons,
      };
    }

    let computedHash: string;
    try {
      computedHash = hashCertificatePayload(offChainPayload);
    } catch (error) {
      return {
        status: "INVALID",
        record_id: offChainPayload.record_id,
        computed_hash: null,
        on_chain_hash: null,
        block_index: null,
        tx_id: null,
        reasons: [error instanceof Error ? error.message : "Invalid off-chain certificate payload."],
      };
    }

    let issuedBlockIndex: number | null = null;
    let issuedTx: Transaction | null = null;
    let revokedOnChain = false;

    for (const block of this.blocks) {
      for (const tx of block.transactions) {
        if (tx.record_id === offChainPayload.record_id) {
          if (tx.tx_type === "ISSUE_CERTIFICATE") {
            issuedBlockIndex = block.index;
            issuedTx = tx;
          } else if (tx.tx_type === "REVOKE_CERTIFICATE") {
            revokedOnChain = true;
          }
        }
      }
    }

    if (!issuedTx || issuedBlockIndex === null) {
      return {
        status: "INVALID",
        record_id: offChainPayload.record_id,
        computed_hash: computedHash,
        on_chain_hash: null,
        block_index: null,
        tx_id: null,
        reasons: [`No on-chain certificate record found for "${offChainPayload.record_id}".`],
      };
    }

    if (computedHash !== issuedTx.certificate_hash) {
      return {
        status: "TAMPERED",
        record_id: offChainPayload.record_id,
        computed_hash: computedHash,
        on_chain_hash: issuedTx.certificate_hash,
        block_index: issuedBlockIndex,
        tx_id: issuedTx.tx_id,
        reasons: ["Recomputed SHA-256 digest of off-chain certificate + salt does not match on-chain hash."],
      };
    }

    const revocationRecord = await this.repository.getRevocationRecord(offChainPayload.record_id);
    if (revokedOnChain || revocationRecord !== null) {
      return {
        status: "REVOKED",
        record_id: offChainPayload.record_id,
        computed_hash: computedHash,
        on_chain_hash: issuedTx.certificate_hash,
        block_index: issuedBlockIndex,
        tx_id: issuedTx.tx_id,
        reasons: [revocationRecord?.reason ?? "Certificate has been revoked on-chain."],
      };
    }

    return {
      status: "VALID",
      record_id: offChainPayload.record_id,
      computed_hash: computedHash,
      on_chain_hash: issuedTx.certificate_hash,
      block_index: issuedBlockIndex,
      tx_id: issuedTx.tx_id,
      reasons: [],
    };
  }
}
