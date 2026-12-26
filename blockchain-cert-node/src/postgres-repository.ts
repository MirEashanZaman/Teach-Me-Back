import { POSTGRES_SCHEMA_SQL } from "./repository.ts";
import type {
  ApprovalSignature,
  Block,
  CertificateHashInput,
  CertificateRecord,
  ChainRepository,
  GenesisRegistry,
  RevocationRecord,
  Transaction,
  TransactionType,
} from "./types.ts";

export interface SqlQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
}

export interface SqlPoolClient {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
  release(): void;
}

export interface SqlPool {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
  connect(): Promise<SqlPoolClient>;
}

interface BlockRow {
  block_index: number;
  timestamp: string;
  previous_hash: string;
  validator_id: string;
  validator_signature: string;
  genesis_registry_json: string | null;
  block_hash: string;
}

interface TransactionRow {
  tx_id: string;
  block_index: number;
  tx_type: TransactionType;
  timestamp: string;
  record_id: string;
  certificate_hash: string;
  issuer_id: string;
  nonce: number;
  issuer_signature: string;
  approvals_json: string;
  revocation_reason: string | null;
}

interface CertificateRow {
  record_id: string;
  certificate_hash: string;
  payload_json: string;
  block_index: number;
  tx_id: string;
  issued_at: string;
}

interface RevocationRow {
  record_id: string;
  certificate_hash: string;
  revoked_by: string;
  reason: string;
  block_index: number;
  tx_id: string;
  revoked_at: string;
}

export class PostgresChainRepository implements ChainRepository {
  private readonly pool: SqlPool;

  constructor(pool: SqlPool) {
    this.pool = pool;
  }

  async initSchema(): Promise<void> {
    await this.pool.query(POSTGRES_SCHEMA_SQL);
  }

  async getBlocks(): Promise<Block[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const blockResult = await client.query<BlockRow>(
        "SELECT block_index, timestamp, previous_hash, validator_id, validator_signature, genesis_registry_json, block_hash FROM blocks ORDER BY block_index ASC",
      );
      const txResult = await client.query<TransactionRow>(
        "SELECT tx_id, block_index, tx_type, timestamp, record_id, certificate_hash, issuer_id, nonce, issuer_signature, approvals_json, revocation_reason FROM transactions ORDER BY block_index ASC, tx_id ASC",
      );
      await client.query("COMMIT");

      const txByBlock = new Map<number, Transaction[]>();
      for (const row of txResult.rows) {
        const tx: Transaction = {
          tx_id: row.tx_id,
          tx_type: row.tx_type,
          timestamp: row.timestamp,
          record_id: row.record_id,
          certificate_hash: row.certificate_hash,
          issuer_id: row.issuer_id,
          nonce: row.nonce,
          issuer_signature: row.issuer_signature,
          approvals: JSON.parse(row.approvals_json) as ApprovalSignature[],
        };
        if (row.revocation_reason !== null) {
          tx.revocation_reason = row.revocation_reason;
        }
        const list = txByBlock.get(row.block_index) ?? [];
        list.push(tx);
        txByBlock.set(row.block_index, list);
      }

      return blockResult.rows.map((row) => {
        const block: Block = {
          index: row.block_index,
          timestamp: row.timestamp,
          previous_hash: row.previous_hash,
          validator_id: row.validator_id,
          validator_signature: row.validator_signature,
          transactions: txByBlock.get(row.block_index) ?? [],
          hash: row.block_hash,
        };
        if (row.genesis_registry_json !== null) {
          block.genesis_registry = JSON.parse(row.genesis_registry_json) as GenesisRegistry;
        }
        return block;
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async appendBlock(block: Block): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO blocks (block_index, timestamp, previous_hash, validator_id, validator_signature, genesis_registry_json, block_hash) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [
          block.index,
          block.timestamp,
          block.previous_hash,
          block.validator_id,
          block.validator_signature,
          block.genesis_registry ? JSON.stringify(block.genesis_registry) : null,
          block.hash,
        ],
      );

      for (const tx of block.transactions) {
        await client.query(
          "INSERT INTO transactions (tx_id, block_index, tx_type, timestamp, record_id, certificate_hash, issuer_id, nonce, issuer_signature, approvals_json, revocation_reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
          [
            tx.tx_id,
            block.index,
            tx.tx_type,
            tx.timestamp,
            tx.record_id,
            tx.certificate_hash,
            tx.issuer_id,
            tx.nonce,
            tx.issuer_signature,
            JSON.stringify(tx.approvals),
            tx.revocation_reason ?? null,
          ],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async saveCertificateRecord(record: CertificateRecord): Promise<void> {
    await this.pool.query(
      "INSERT INTO certificate_records (record_id, certificate_hash, payload_json, block_index, tx_id, issued_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        record.record_id,
        record.certificate_hash,
        JSON.stringify(record.payload),
        record.block_index,
        record.tx_id,
        record.issued_at,
      ],
    );
  }

  async getCertificateRecord(recordId: string): Promise<CertificateRecord | null> {
    const result = await this.pool.query<CertificateRow>(
      "SELECT record_id, certificate_hash, payload_json, block_index, tx_id, issued_at FROM certificate_records WHERE record_id = $1",
      [recordId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return {
      record_id: row.record_id,
      certificate_hash: row.certificate_hash,
      payload: JSON.parse(row.payload_json) as CertificateHashInput,
      block_index: row.block_index,
      tx_id: row.tx_id,
      issued_at: row.issued_at,
    };
  }

  async saveRevocationRecord(record: RevocationRecord): Promise<void> {
    await this.pool.query(
      "INSERT INTO revocation_records (record_id, certificate_hash, revoked_by, reason, block_index, tx_id, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        record.record_id,
        record.certificate_hash,
        record.revoked_by,
        record.reason,
        record.block_index,
        record.tx_id,
        record.revoked_at,
      ],
    );
  }

  async getRevocationRecord(recordId: string): Promise<RevocationRecord | null> {
    const result = await this.pool.query<RevocationRow>(
      "SELECT record_id, certificate_hash, revoked_by, reason, block_index, tx_id, revoked_at FROM revocation_records WHERE record_id = $1",
      [recordId],
    );
    return result.rows[0] ?? null;
  }

  async getAllRevocationRecords(): Promise<RevocationRecord[]> {
    const result = await this.pool.query<RevocationRow>(
      "SELECT record_id, certificate_hash, revoked_by, reason, block_index, tx_id, revoked_at FROM revocation_records ORDER BY revoked_at ASC",
    );
    return result.rows;
  }
}
