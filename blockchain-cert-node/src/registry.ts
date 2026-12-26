import { hashBlockBody } from "./canonical.ts";
import { signCanonicalPayload, verifyCanonicalSignature } from "./crypto.ts";
import type {
  ApprovalSignature,
  Block,
  BlockHeaderBody,
  GenesisRegistry,
  Transaction,
  TransactionBody,
} from "./types.ts";

export const GENESIS_PREVIOUS_HASH = "0".repeat(64);

export interface KeyRevocationHook {
  isKeyRevoked(keyId: string): boolean;
  isKeyRevokedAtHeight?(keyId: string, blockHeight: number): boolean;
  getRegistryAtHeight?(blockHeight: number): GenesisRegistry;
}

export interface AuthorityCheckResult {
  authorized: boolean;
  reason?: string;
}

export function extractTransactionBody(tx: Transaction): TransactionBody {
  const body: TransactionBody = {
    tx_id: tx.tx_id,
    tx_type: tx.tx_type,
    timestamp: tx.timestamp,
    record_id: tx.record_id,
    certificate_hash: tx.certificate_hash,
    issuer_id: tx.issuer_id,
    nonce: tx.nonce,
  };
  if (tx.revocation_reason !== undefined) {
    body.revocation_reason = tx.revocation_reason;
  }
  return body;
}

export function extractBlockHeaderBody(block: Block): BlockHeaderBody {
  const body: BlockHeaderBody = {
    index: block.index,
    timestamp: block.timestamp,
    previous_hash: block.previous_hash,
    validator_id: block.validator_id,
    transactions: block.transactions,
  };
  if (block.genesis_registry !== undefined) {
    body.genesis_registry = block.genesis_registry;
  }
  return body;
}

export function isKeyRevoked(
  registry: GenesisRegistry,
  keyId: string,
  revocationHook?: KeyRevocationHook,
  blockHeight?: number,
): boolean {
  if (registry.revoked_key_ids.includes(keyId)) {
    return true;
  }
  if (!revocationHook) {
    return false;
  }
  if (blockHeight !== undefined && revocationHook.isKeyRevokedAtHeight) {
    return revocationHook.isKeyRevokedAtHeight(keyId, blockHeight);
  }
  return revocationHook.isKeyRevoked(keyId);
}

export function verifyValidatorAuthority(
  registry: GenesisRegistry,
  validatorId: string,
  blockBody: BlockHeaderBody,
  signatureHex: string,
  revocationHook?: KeyRevocationHook,
  blockHeight?: number,
): AuthorityCheckResult {
  const effectiveRegistry =
    blockHeight !== undefined && revocationHook?.getRegistryAtHeight
      ? revocationHook.getRegistryAtHeight(blockHeight)
      : registry;
  const publicKey = effectiveRegistry.validator_public_keys[validatorId];
  if (!publicKey) {
    return { authorized: false, reason: `Unknown validator "${validatorId}".` };
  }
  if (isKeyRevoked(effectiveRegistry, validatorId, revocationHook, blockHeight)) {
    return { authorized: false, reason: `Validator key "${validatorId}" is revoked.` };
  }
  if (!verifyCanonicalSignature(blockBody, signatureHex, publicKey)) {
    return { authorized: false, reason: `Invalid validator signature for "${validatorId}".` };
  }
  return { authorized: true };
}

export function verifyIssuerAuthority(
  registry: GenesisRegistry,
  issuerId: string,
  txBody: TransactionBody,
  signatureHex: string,
  revocationHook?: KeyRevocationHook,
  blockHeight?: number,
): AuthorityCheckResult {
  const effectiveRegistry =
    blockHeight !== undefined && revocationHook?.getRegistryAtHeight
      ? revocationHook.getRegistryAtHeight(blockHeight)
      : registry;
  const publicKey = effectiveRegistry.issuer_public_keys[issuerId];
  if (!publicKey) {
    return { authorized: false, reason: `Unknown issuer "${issuerId}".` };
  }
  if (isKeyRevoked(effectiveRegistry, issuerId, revocationHook, blockHeight)) {
    return { authorized: false, reason: `Issuer key "${issuerId}" is revoked.` };
  }
  if (!verifyCanonicalSignature(txBody, signatureHex, publicKey)) {
    return { authorized: false, reason: `Invalid issuer signature for "${issuerId}".` };
  }
  return { authorized: true };
}

export function verifyDualApprovals(
  registry: GenesisRegistry,
  approvals: ApprovalSignature[],
  txBody: TransactionBody,
  revocationHook?: KeyRevocationHook,
  blockHeight?: number,
): AuthorityCheckResult {
  const effectiveRegistry =
    blockHeight !== undefined && revocationHook?.getRegistryAtHeight
      ? revocationHook.getRegistryAtHeight(blockHeight)
      : registry;
  const required = Math.max(2, effectiveRegistry.required_approvals);
  const seenApprovers = new Set<string>();
  let validCount = 0;

  for (const approval of approvals) {
    if (seenApprovers.has(approval.approver_id)) {
      return {
        authorized: false,
        reason: `Duplicate approval from "${approval.approver_id}".`,
      };
    }
    const publicKey = effectiveRegistry.approver_public_keys[approval.approver_id];
    if (!publicKey) {
      return {
        authorized: false,
        reason: `Unknown approver "${approval.approver_id}".`,
      };
    }
    if (isKeyRevoked(effectiveRegistry, approval.approver_id, revocationHook, blockHeight)) {
      return {
        authorized: false,
        reason: `Approver key "${approval.approver_id}" is revoked.`,
      };
    }
    if (!verifyCanonicalSignature(txBody, approval.signature_hex, publicKey)) {
      return {
        authorized: false,
        reason: `Invalid approval signature from "${approval.approver_id}".`,
      };
    }
    seenApprovers.add(approval.approver_id);
    validCount += 1;
  }

  if (validCount < required) {
    return {
      authorized: false,
      reason: `Dual approval requires at least ${required} valid approvers; received ${validCount}.`,
    };
  }

  return { authorized: true };
}

export function verifyTransactionAuthority(
  registry: GenesisRegistry,
  transaction: Transaction,
  revocationHook?: KeyRevocationHook,
  blockHeight?: number,
): AuthorityCheckResult {
  const txBody = extractTransactionBody(transaction);
  const issuerCheck = verifyIssuerAuthority(
    registry,
    transaction.issuer_id,
    txBody,
    transaction.issuer_signature,
    revocationHook,
    blockHeight,
  );
  if (!issuerCheck.authorized) {
    return issuerCheck;
  }
  return verifyDualApprovals(registry, transaction.approvals, txBody, revocationHook, blockHeight);
}

export function createGenesisBlock(
  registry: GenesisRegistry,
  validatorId: string,
  validatorPrivateKeyPem: string,
  timestamp: string = new Date().toISOString(),
): Block {
  if (!registry.validator_public_keys[validatorId]) {
    throw new Error(`Genesis validator "${validatorId}" is not registered in validator_public_keys.`);
  }
  if (registry.required_approvals < 2) {
    throw new Error("Genesis registry must require at least 2 dual-approvals.");
  }

  const headerBody: BlockHeaderBody = {
    index: 0,
    timestamp,
    previous_hash: GENESIS_PREVIOUS_HASH,
    validator_id: validatorId,
    transactions: [],
    genesis_registry: registry,
  };
  const validator_signature = signCanonicalPayload(headerBody, validatorPrivateKeyPem);
  const hash = hashBlockBody(headerBody);

  return {
    ...headerBody,
    validator_signature,
    hash,
  };
}
