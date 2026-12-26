import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface NonceTransactionEnvelope {
  tx_id: string;
  signer_id: string;
  nonce: number;
  timestamp: string;
}

export interface NonceValidationOptions {
  nowMs?: number;
  maxTxAgeMs?: number;
  maxClockSkewMs?: number;
}

export interface NonceStoreSnapshot {
  last_nonces: Record<string, number>;
  seen_tx_ids: string[];
}

export interface NonceCheckResult {
  valid: boolean;
  reason?: string;
}

const DEFAULT_MAX_TX_AGE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CLOCK_SKEW_MS = 60 * 1000;

export class NonceStore {
  private readonly lastNonces: Map<string, number>;
  private readonly seenTxIds: Set<string>;
  private readonly filePath?: string;

  constructor(initialSnapshot?: NonceStoreSnapshot, filePath?: string) {
    this.lastNonces = new Map<string, number>(
      Object.entries(initialSnapshot?.last_nonces ?? {}),
    );
    this.seenTxIds = new Set<string>(initialSnapshot?.seen_tx_ids ?? []);
    this.filePath = filePath;
  }

  static loadFromFile(filePath: string): NonceStore {
    if (!existsSync(filePath)) {
      return new NonceStore(undefined, filePath);
    }
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as NonceStoreSnapshot;
    return new NonceStore(
      {
        last_nonces: parsed.last_nonces ?? {},
        seen_tx_ids: Array.isArray(parsed.seen_tx_ids) ? parsed.seen_tx_ids : [],
      },
      filePath,
    );
  }

  static fromSnapshot(snapshot: NonceStoreSnapshot, filePath?: string): NonceStore {
    return new NonceStore(snapshot, filePath);
  }

  exportSnapshot(): NonceStoreSnapshot {
    return {
      last_nonces: Object.fromEntries(this.lastNonces.entries()),
      seen_tx_ids: Array.from(this.seenTxIds.values()),
    };
  }

  getLastNonce(signerId: string): number {
    return this.lastNonces.get(signerId) ?? 0;
  }

  hasSeenTxId(txId: string): boolean {
    return this.seenTxIds.has(txId);
  }

  validate(
    envelope: NonceTransactionEnvelope,
    options: NonceValidationOptions = {},
  ): NonceCheckResult {
    if (!envelope.tx_id || envelope.tx_id.trim().length === 0) {
      return { valid: false, reason: "Transaction tx_id must be non-empty." };
    }
    if (!envelope.signer_id || envelope.signer_id.trim().length === 0) {
      return { valid: false, reason: "Transaction signer_id must be non-empty." };
    }
    if (this.seenTxIds.has(envelope.tx_id)) {
      return { valid: false, reason: `Duplicate or replayed tx_id "${envelope.tx_id}".` };
    }

    if (!Number.isInteger(envelope.nonce) || envelope.nonce < 1) {
      return { valid: false, reason: "Transaction nonce must be a positive integer." };
    }
    const expectedNonce = this.getLastNonce(envelope.signer_id) + 1;
    if (envelope.nonce < expectedNonce) {
      return {
        valid: false,
        reason: `Replayed nonce ${envelope.nonce} for "${envelope.signer_id}"; expected ${expectedNonce}.`,
      };
    }
    if (envelope.nonce > expectedNonce) {
      return {
        valid: false,
        reason: `Out-of-order nonce ${envelope.nonce} for "${envelope.signer_id}"; expected ${expectedNonce}.`,
      };
    }

    const parsedTimestamp = Date.parse(envelope.timestamp);
    if (!Number.isFinite(parsedTimestamp)) {
      return { valid: false, reason: `Invalid transaction timestamp "${envelope.timestamp}".` };
    }
    const nowMs = options.nowMs ?? Date.now();
    const maxTxAgeMs = options.maxTxAgeMs ?? DEFAULT_MAX_TX_AGE_MS;
    const maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;

    if (nowMs - parsedTimestamp > maxTxAgeMs) {
      return { valid: false, reason: `Expired transaction timestamp "${envelope.timestamp}".` };
    }
    if (parsedTimestamp - nowMs > maxClockSkewMs) {
      return { valid: false, reason: `Future transaction timestamp "${envelope.timestamp}" exceeds allowed clock skew.` };
    }

    return { valid: true };
  }

  commit(
    envelope: NonceTransactionEnvelope,
    options: NonceValidationOptions = {},
  ): void {
    const check = this.validate(envelope, options);
    if (!check.valid) {
      throw new Error(check.reason ?? "Nonce validation failed.");
    }
    this.lastNonces.set(envelope.signer_id, envelope.nonce);
    this.seenTxIds.add(envelope.tx_id);
    this.persistIfConfigured();
  }

  private persistIfConfigured(): void {
    if (!this.filePath) {
      return;
    }
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(this.exportSnapshot(), null, 2), "utf8");
    renameSync(tempPath, this.filePath);
  }
}
