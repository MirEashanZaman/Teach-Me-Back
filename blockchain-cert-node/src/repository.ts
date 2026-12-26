import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  Block,
  CertificateRecord,
  ChainRepository,
  RevocationRecord,
} from "./types.ts";

export const POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS blocks (
  block_index INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  validator_id TEXT NOT NULL,
  validator_signature TEXT NOT NULL,
  genesis_registry_json TEXT,
  block_hash TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS transactions (
  tx_id TEXT PRIMARY KEY,
  block_index INTEGER NOT NULL REFERENCES blocks(block_index),
  tx_type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  record_id TEXT NOT NULL,
  certificate_hash TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  nonce INTEGER NOT NULL,
  issuer_signature TEXT NOT NULL,
  approvals_json TEXT NOT NULL,
  revocation_reason TEXT
);

CREATE TABLE IF NOT EXISTS certificate_records (
  record_id TEXT PRIMARY KEY,
  certificate_hash TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  block_index INTEGER NOT NULL REFERENCES blocks(block_index),
  tx_id TEXT NOT NULL REFERENCES transactions(tx_id),
  issued_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revocation_records (
  record_id TEXT PRIMARY KEY,
  certificate_hash TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  block_index INTEGER NOT NULL REFERENCES blocks(block_index),
  tx_id TEXT NOT NULL REFERENCES transactions(tx_id),
  revoked_at TEXT NOT NULL
);
`.trim();

interface PersistedLedgerState {
  blocks: Block[];
  certificates: Record<string, CertificateRecord>;
  revocations: Record<string, RevocationRecord>;
}

export class JsonFileChainRepository implements ChainRepository {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private readState(): PersistedLedgerState {
    if (!existsSync(this.filePath)) {
      return {
        blocks: [],
        certificates: {},
        revocations: {},
      };
    }
    const raw = readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedLedgerState;
    return {
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
      certificates: parsed.certificates ?? {},
      revocations: parsed.revocations ?? {},
    };
  }

  private writeState(state: PersistedLedgerState): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tempPath, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, this.filePath);
  }

  async getBlocks(): Promise<Block[]> {
    return this.readState().blocks;
  }

  async appendBlock(block: Block): Promise<void> {
    const state = this.readState();
    state.blocks.push(block);
    this.writeState(state);
  }

  async saveCertificateRecord(record: CertificateRecord): Promise<void> {
    const state = this.readState();
    state.certificates[record.record_id] = record;
    this.writeState(state);
  }

  async getCertificateRecord(recordId: string): Promise<CertificateRecord | null> {
    const state = this.readState();
    return state.certificates[recordId] ?? null;
  }

  async saveRevocationRecord(record: RevocationRecord): Promise<void> {
    const state = this.readState();
    state.revocations[record.record_id] = record;
    this.writeState(state);
  }

  async getRevocationRecord(recordId: string): Promise<RevocationRecord | null> {
    const state = this.readState();
    return state.revocations[recordId] ?? null;
  }

  async getAllRevocationRecords(): Promise<RevocationRecord[]> {
    const state = this.readState();
    return Object.values(state.revocations);
  }
}
