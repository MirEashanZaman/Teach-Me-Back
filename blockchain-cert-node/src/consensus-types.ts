import type { Block } from "./types.ts";

export const POA_VALIDATOR_COUNT = 4;
export const POA_QUORUM_SIZE = 3;

export type ConsensusStage = "PROPOSE" | "PREVOTE" | "PRECOMMIT" | "ROUND_CHANGE";

export interface ConsensusMessageBase {
  height: number;
  round: number;
  stage: ConsensusStage;
  validator_id: string;
  timestamp: string;
  signature_hex: string;
}

export interface ProposalMessage extends ConsensusMessageBase {
  stage: "PROPOSE";
  block_hash: string;
  block: Block;
  valid_round: number | null;
  valid_round_proof?: PrevoteMessage[];
}

export interface PrevoteMessage extends ConsensusMessageBase {
  stage: "PREVOTE";
  block_hash: string | null;
}

export interface PrecommitMessage extends ConsensusMessageBase {
  stage: "PRECOMMIT";
  block_hash: string | null;
}

export interface RoundChangeMessage extends ConsensusMessageBase {
  stage: "ROUND_CHANGE";
  prepared_round: number | null;
  prepared_block_hash: string | null;
}

export type ConsensusMessage =
  | ProposalMessage
  | PrevoteMessage
  | PrecommitMessage
  | RoundChangeMessage;

export interface VoteLockState {
  height: number;
  round: number;
  locked_round: number | null;
  locked_block_hash: string | null;
  valid_round: number | null;
  valid_block_hash: string | null;
}

export interface QuorumCertificate {
  height: number;
  round: number;
  block_hash: string;
  precommits: PrecommitMessage[];
}

export function requiredQuorum(totalValidators: number = POA_VALIDATOR_COUNT): number {
  if (totalValidators < 1) {
    throw new Error("totalValidators must be at least 1.");
  }
  return Math.floor((2 * totalValidators) / 3) + 1;
}

export function hasQuorum(
  matchingVotes: number,
  totalValidators: number = POA_VALIDATOR_COUNT,
): boolean {
  return matchingVotes >= requiredQuorum(totalValidators);
}

export class ConsensusRoundGuard {
  private readonly recordedVotes: Map<string, string | null>;

  constructor() {
    this.recordedVotes = new Map<string, string | null>();
  }

  private voteKey(
    height: number,
    round: number,
    stage: ConsensusStage,
    validatorId: string,
  ): string {
    return `${height}:${round}:${stage}:${validatorId}`;
  }

  recordVote(
    height: number,
    round: number,
    stage: ConsensusStage,
    validatorId: string,
    targetBlockHash: string | null,
  ): void {
    const key = this.voteKey(height, round, stage, validatorId);
    if (this.recordedVotes.has(key)) {
      const existing = this.recordedVotes.get(key);
      if (existing !== targetBlockHash) {
        throw new Error(
          `Equivocation detected for validator "${validatorId}" at height ${height}, round ${round}, stage ${stage}.`,
        );
      }
      throw new Error(
        `Duplicate vote rejected for validator "${validatorId}" at height ${height}, round ${round}, stage ${stage}.`,
      );
    }
    this.recordedVotes.set(key, targetBlockHash);
  }

  hasVoted(
    height: number,
    round: number,
    stage: ConsensusStage,
    validatorId: string,
  ): boolean {
    return this.recordedVotes.has(this.voteKey(height, round, stage, validatorId));
  }
}
