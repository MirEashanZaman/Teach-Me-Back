import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalSerialize } from "./canonical.ts";
import type { CertificateBlockchain } from "./chain.ts";
import { signCanonicalPayload, verifyCanonicalSignature } from "./crypto.ts";
import { isKeyRevoked, type KeyRevocationHook } from "./registry.ts";
import type { Block } from "./types.ts";

export interface CheckpointBody {
  height: number;
  block_hash: string;
  timestamp: string;
  validator_id: string;
}

export interface SignedCheckpoint extends CheckpointBody {
  signature_hex: string;
}

export interface CheckpointVerificationResult {
  valid: boolean;
  reasons: string[];
}

export class CheckpointService {
  createSignedCheckpoint(
    block: Block,
    validatorId: string,
    validatorPrivateKeyPem: string,
    timestamp: string = new Date().toISOString(),
  ): SignedCheckpoint {
    const body: CheckpointBody = {
      height: block.index,
      block_hash: block.hash,
      timestamp,
      validator_id: validatorId,
    };
    const signature_hex = signCanonicalPayload(body, validatorPrivateKeyPem);
    return {
      ...body,
      signature_hex,
    };
  }

  appendCheckpointToLog(logFilePath: string, checkpoint: SignedCheckpoint): void {
    const dir = dirname(logFilePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    appendFileSync(logFilePath, `${canonicalSerialize(checkpoint)}\n`, "utf8");
  }

  readCheckpointsFromLog(logFilePath: string): SignedCheckpoint[] {
    if (!existsSync(logFilePath)) {
      return [];
    }
    const content = readFileSync(logFilePath, "utf8");
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as SignedCheckpoint);
  }
}

export function verifyCheckpointAgainstChain(
  checkpoint: SignedCheckpoint,
  chain: CertificateBlockchain,
  revocationHook?: KeyRevocationHook,
): CheckpointVerificationResult {
  const reasons: string[] = [];
  const registry = chain.getRegistry();
  const publicKey = registry.validator_public_keys[checkpoint.validator_id];

  if (!publicKey) {
    reasons.push(`Unknown checkpoint validator "${checkpoint.validator_id}".`);
  } else if (isKeyRevoked(registry, checkpoint.validator_id, revocationHook)) {
    reasons.push(`Checkpoint validator key "${checkpoint.validator_id}" is revoked.`);
  } else {
    const body: CheckpointBody = {
      height: checkpoint.height,
      block_hash: checkpoint.block_hash,
      timestamp: checkpoint.timestamp,
      validator_id: checkpoint.validator_id,
    };
    if (!verifyCanonicalSignature(body, checkpoint.signature_hex, publicKey)) {
      reasons.push(`Invalid checkpoint signature for validator "${checkpoint.validator_id}".`);
    }
  }

  const blocks = chain.getBlocks();
  const blockAtHeight = blocks[checkpoint.height];
  if (!blockAtHeight) {
    reasons.push(`Chain does not contain a block at checkpoint height ${checkpoint.height}.`);
  } else if (blockAtHeight.hash !== checkpoint.block_hash) {
    reasons.push(
      `Historical rewrite detected at height ${checkpoint.height}: checkpoint hash ${checkpoint.block_hash} != chain hash ${blockAtHeight.hash}.`,
    );
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}
