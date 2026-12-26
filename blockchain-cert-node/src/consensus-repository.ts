import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ConsensusMessage,
  ConsensusStage,
  PrevoteMessage,
  ProposalMessage,
  VoteLockState,
} from "./consensus-types.ts";
import type { SqlPool } from "./postgres-repository.ts";

export type VoteDeliveryState = "COMMITTED_LOCAL" | "TRANSMITTED" | "PEER_ACKED";

export type CrashPoint =
  | "BEFORE_PERSIST"
  | "DURING_PERSIST"
  | "AFTER_COMMIT_BEFORE_BROADCAST"
  | "AFTER_BROADCAST";

export interface CrashContext {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
}

export type CrashInjector = (point: CrashPoint, context: CrashContext) => void;

export interface LockEvidence {
  locked_proposal?: ProposalMessage;
  prevote_proof?: PrevoteMessage[];
}

export interface DurableVoteRecord {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
  block_hash: string | null;
  message: ConsensusMessage;
  delivery_state: VoteDeliveryState;
  peer_acks: Record<string, string>;
  committed_at: string;
  transmitted_at?: string;
  acked_at?: string;
}

export interface DurableConsensusState {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
  vote_lock: VoteLockState;
  lock_evidence: LockEvidence;
  votes: DurableVoteRecord[];
}

export interface AtomicVoteCommitInput {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
  vote_lock: VoteLockState;
  lock_evidence: LockEvidence;
  vote: DurableVoteRecord;
  beforeCommitHook?: () => void;
}

export interface ConsensusStateRepository {
  loadState(validatorId: string): Promise<DurableConsensusState | null>;
  commitVoteAndState(input: AtomicVoteCommitInput): Promise<void>;
  markVoteTransmitted(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    transmittedAt: string,
  ): Promise<void>;
  recordPeerAck(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    peerId: string,
    ackedAt: string,
  ): Promise<void>;
}

export const POSTGRES_CONSENSUS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS consensus_state (
  validator_id TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  round INTEGER NOT NULL,
  stage TEXT NOT NULL,
  vote_lock_json TEXT NOT NULL,
  lock_evidence_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consensus_votes (
  validator_id TEXT NOT NULL,
  height INTEGER NOT NULL,
  round INTEGER NOT NULL,
  stage TEXT NOT NULL,
  block_hash TEXT,
  message_json TEXT NOT NULL,
  delivery_state TEXT NOT NULL,
  peer_acks_json TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  transmitted_at TEXT,
  acked_at TEXT,
  PRIMARY KEY (validator_id, height, round, stage)
);
`.trim();

interface ConsensusStateRow {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
  vote_lock_json: string;
  lock_evidence_json: string;
}

interface ConsensusVoteRow {
  validator_id: string;
  height: number;
  round: number;
  stage: ConsensusStage;
  block_hash: string | null;
  message_json: string;
  delivery_state: VoteDeliveryState;
  peer_acks_json: string;
  committed_at: string;
  transmitted_at: string | null;
  acked_at: string | null;
}

export class PostgresConsensusRepository implements ConsensusStateRepository {
  private readonly pool: SqlPool;

  constructor(pool: SqlPool) {
    this.pool = pool;
  }

  async initSchema(): Promise<void> {
    await this.pool.query(POSTGRES_CONSENSUS_SCHEMA_SQL);
  }

  async loadState(validatorId: string): Promise<DurableConsensusState | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const stateResult = await client.query<ConsensusStateRow>(
        "SELECT validator_id, height, round, stage, vote_lock_json, lock_evidence_json FROM consensus_state WHERE validator_id = $1",
        [validatorId],
      );
      const stateRow = stateResult.rows[0];
      if (!stateRow) {
        await client.query("COMMIT");
        return null;
      }
      const votesResult = await client.query<ConsensusVoteRow>(
        "SELECT validator_id, height, round, stage, block_hash, message_json, delivery_state, peer_acks_json, committed_at, transmitted_at, acked_at FROM consensus_votes WHERE validator_id = $1 ORDER BY height ASC, round ASC, committed_at ASC",
        [validatorId],
      );
      await client.query("COMMIT");

      const votes: DurableVoteRecord[] = votesResult.rows.map((row) => {
        const record: DurableVoteRecord = {
          validator_id: row.validator_id,
          height: row.height,
          round: row.round,
          stage: row.stage,
          block_hash: row.block_hash,
          message: JSON.parse(row.message_json) as ConsensusMessage,
          delivery_state: row.delivery_state,
          peer_acks: JSON.parse(row.peer_acks_json) as Record<string, string>,
          committed_at: row.committed_at,
        };
        if (row.transmitted_at !== null) {
          record.transmitted_at = row.transmitted_at;
        }
        if (row.acked_at !== null) {
          record.acked_at = row.acked_at;
        }
        return record;
      });

      return {
        validator_id: stateRow.validator_id,
        height: stateRow.height,
        round: stateRow.round,
        stage: stateRow.stage,
        vote_lock: JSON.parse(stateRow.vote_lock_json) as VoteLockState,
        lock_evidence: JSON.parse(stateRow.lock_evidence_json) as LockEvidence,
        votes,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async commitVoteAndState(input: AtomicVoteCommitInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO consensus_state (validator_id, height, round, stage, vote_lock_json, lock_evidence_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (validator_id) DO UPDATE SET height = EXCLUDED.height, round = EXCLUDED.round, stage = EXCLUDED.stage, vote_lock_json = EXCLUDED.vote_lock_json, lock_evidence_json = EXCLUDED.lock_evidence_json, updated_at = EXCLUDED.updated_at",
        [
          input.validator_id,
          input.height,
          input.round,
          input.stage,
          JSON.stringify(input.vote_lock),
          JSON.stringify(input.lock_evidence),
          input.vote.committed_at,
        ],
      );
      await client.query(
        "INSERT INTO consensus_votes (validator_id, height, round, stage, block_hash, message_json, delivery_state, peer_acks_json, committed_at, transmitted_at, acked_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        [
          input.vote.validator_id,
          input.vote.height,
          input.vote.round,
          input.vote.stage,
          input.vote.block_hash,
          JSON.stringify(input.vote.message),
          input.vote.delivery_state,
          JSON.stringify(input.vote.peer_acks),
          input.vote.committed_at,
          input.vote.transmitted_at ?? null,
          input.vote.acked_at ?? null,
        ],
      );
      if (input.beforeCommitHook) {
        input.beforeCommitHook();
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async markVoteTransmitted(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    transmittedAt: string,
  ): Promise<void> {
    await this.pool.query(
      "UPDATE consensus_votes SET delivery_state = CASE WHEN delivery_state = 'PEER_ACKED' THEN 'PEER_ACKED' ELSE 'TRANSMITTED' END, transmitted_at = $5 WHERE validator_id = $1 AND height = $2 AND round = $3 AND stage = $4",
      [validatorId, height, round, stage, transmittedAt],
    );
  }

  async recordPeerAck(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    peerId: string,
    ackedAt: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ peer_acks_json: string }>(
        "SELECT peer_acks_json FROM consensus_votes WHERE validator_id = $1 AND height = $2 AND round = $3 AND stage = $4",
        [validatorId, height, round, stage],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new Error(
          `Cannot record peer ack for missing vote (${validatorId}, ${height}, ${round}, ${stage}).`,
        );
      }
      const peerAcks = JSON.parse(row.peer_acks_json) as Record<string, string>;
      peerAcks[peerId] = ackedAt;
      await client.query(
        "UPDATE consensus_votes SET delivery_state = 'PEER_ACKED', peer_acks_json = $5, acked_at = $6 WHERE validator_id = $1 AND height = $2 AND round = $3 AND stage = $4",
        [validatorId, height, round, stage, JSON.stringify(peerAcks), ackedAt],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

interface PersistedConsensusFile {
  states: Record<string, DurableConsensusState>;
}

export class JsonFileConsensusRepository implements ConsensusStateRepository {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private readFile(): PersistedConsensusFile {
    if (!existsSync(this.filePath)) {
      return { states: {} };
    }
    const raw = readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedConsensusFile;
    return {
      states: parsed.states ?? {},
    };
  }

  private writeFileAtomic(data: PersistedConsensusFile): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, this.filePath);
  }

  async loadState(validatorId: string): Promise<DurableConsensusState | null> {
    const file = this.readFile();
    const state = file.states[validatorId];
    return state ? (JSON.parse(JSON.stringify(state)) as DurableConsensusState) : null;
  }

  async commitVoteAndState(input: AtomicVoteCommitInput): Promise<void> {
    const file = this.readFile();
    const existing = file.states[input.validator_id];
    const existingVotes = existing ? existing.votes.slice() : [];

    const duplicate = existingVotes.find(
      (vote) =>
        vote.validator_id === input.vote.validator_id &&
        vote.height === input.vote.height &&
        vote.round === input.vote.round &&
        vote.stage === input.vote.stage,
    );
    if (duplicate) {
      throw new Error(
        `Unique constraint violation: vote already committed for (${input.vote.validator_id}, ${input.vote.height}, ${input.vote.round}, ${input.vote.stage}).`,
      );
    }

    const nextState: DurableConsensusState = {
      validator_id: input.validator_id,
      height: input.height,
      round: input.round,
      stage: input.stage,
      vote_lock: { ...input.vote_lock },
      lock_evidence: JSON.parse(JSON.stringify(input.lock_evidence)) as LockEvidence,
      votes: [...existingVotes, JSON.parse(JSON.stringify(input.vote)) as DurableVoteRecord],
    };

    const stagedFile: PersistedConsensusFile = {
      states: {
        ...file.states,
        [input.validator_id]: nextState,
      },
    };

    if (input.beforeCommitHook) {
      input.beforeCommitHook();
    }

    this.writeFileAtomic(stagedFile);
  }

  async markVoteTransmitted(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    transmittedAt: string,
  ): Promise<void> {
    const file = this.readFile();
    const state = file.states[validatorId];
    if (!state) {
      return;
    }
    const vote = state.votes.find(
      (entry) =>
        entry.validator_id === validatorId &&
        entry.height === height &&
        entry.round === round &&
        entry.stage === stage,
    );
    if (!vote) {
      return;
    }
    if (vote.delivery_state !== "PEER_ACKED") {
      vote.delivery_state = "TRANSMITTED";
    }
    vote.transmitted_at = transmittedAt;
    this.writeFileAtomic(file);
  }

  async recordPeerAck(
    validatorId: string,
    height: number,
    round: number,
    stage: ConsensusStage,
    peerId: string,
    ackedAt: string,
  ): Promise<void> {
    const file = this.readFile();
    const state = file.states[validatorId];
    if (!state) {
      throw new Error(`No durable consensus state found for validator "${validatorId}".`);
    }
    const vote = state.votes.find(
      (entry) =>
        entry.validator_id === validatorId &&
        entry.height === height &&
        entry.round === round &&
        entry.stage === stage,
    );
    if (!vote) {
      throw new Error(
        `Cannot record peer ack for missing vote (${validatorId}, ${height}, ${round}, ${stage}).`,
      );
    }
    vote.peer_acks[peerId] = ackedAt;
    vote.delivery_state = "PEER_ACKED";
    vote.acked_at = ackedAt;
    this.writeFileAtomic(file);
  }
}
