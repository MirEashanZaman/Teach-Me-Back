import { hashBlockBody } from "./canonical.ts";
import type {
  ConsensusStateRepository,
  CrashInjector,
  DurableVoteRecord,
  LockEvidence,
} from "./consensus-repository.ts";
import {
  ConsensusRoundGuard,
  hasQuorum,
  type ConsensusMessage,
  type ConsensusStage,
  type PrecommitMessage,
  type PrevoteMessage,
  type ProposalMessage,
  type QuorumCertificate,
  type RoundChangeMessage,
  type VoteLockState,
} from "./consensus-types.ts";
import { signCanonicalPayload, verifyCanonicalSignature } from "./crypto.ts";
import type { NonceStore } from "./nonce-store.ts";
import {
  extractBlockHeaderBody,
  isKeyRevoked,
  verifyTransactionAuthority,
  verifyValidatorAuthority,
  type KeyRevocationHook,
} from "./registry.ts";
import type { Block, GenesisRegistry } from "./types.ts";

export interface ConsensusCallbacks {
  onBroadcastProposal(msg: ProposalMessage): Promise<void>;
  onBroadcastPrevote(msg: PrevoteMessage): Promise<void>;
  onBroadcastPrecommit(msg: PrecommitMessage): Promise<void>;
  onBroadcastRoundChange(msg: RoundChangeMessage): Promise<void>;
  onCommit(block: Block, qc: QuorumCertificate): Promise<void>;
  getExpectedPreviousHash(height: number): string;
}

export function selectRoundRobinProposer(
  validatorIds: readonly string[],
  height: number,
  round: number,
): string {
  if (validatorIds.length === 0) {
    throw new Error("Validator set cannot be empty.");
  }
  return validatorIds[(height + round) % validatorIds.length];
}

function unsignedMessageBody(msg: ConsensusMessage): Record<string, unknown> {
  const { signature_hex: _sig, ...rest } = msg;
  return rest;
}

export interface ConsensusRecoverySummary {
  recovered: boolean;
  height: number;
  round: number;
  recoveredVotes: DurableVoteRecord[];
  retransmittedVotes: DurableVoteRecord[];
  lockEvidence: LockEvidence;
}

export class ConsensusEngine {
  private readonly validatorId: string;
  private readonly privateKeyPem: string;
  private readonly validatorIds: readonly string[];
  private readonly registry: GenesisRegistry;
  private readonly revocationHook?: KeyRevocationHook;
  private readonly nonceStore?: NonceStore;
  private readonly consensusRepository?: ConsensusStateRepository;
  private readonly crashInjector?: CrashInjector;
  private readonly callbacks: ConsensusCallbacks;
  private readonly roundGuard: ConsensusRoundGuard;
  private readonly proposalsByRound: Map<string, ProposalMessage>;
  private readonly prevotesByRoundHash: Map<string, Map<string, PrevoteMessage>>;
  private readonly precommitsByRoundHash: Map<string, Map<string, PrecommitMessage>>;
  private readonly roundChangesByTarget: Map<string, Map<string, RoundChangeMessage>>;
  private readonly sentPrevoteRounds: Set<string>;
  private readonly sentPrecommitRounds: Set<string>;
  private readonly sentRoundChangeTargets: Set<string>;
  private readonly committedHeights: Set<number>;
  private height: number;
  private round: number;
  private voteLock: VoteLockState;
  private lockedProposal: ProposalMessage | undefined;
  private validRoundProof: PrevoteMessage[] | undefined;

  constructor(
    validatorId: string,
    privateKeyPem: string,
    validatorIds: readonly string[],
    registry: GenesisRegistry,
    initialHeight: number,
    callbacks: ConsensusCallbacks,
    revocationHook?: KeyRevocationHook,
    nonceStore?: NonceStore,
    consensusRepository?: ConsensusStateRepository,
    crashInjector?: CrashInjector,
  ) {
    this.validatorId = validatorId;
    this.privateKeyPem = privateKeyPem;
    this.validatorIds = validatorIds.slice();
    this.registry = registry;
    this.revocationHook = revocationHook;
    this.nonceStore = nonceStore;
    this.consensusRepository = consensusRepository;
    this.crashInjector = crashInjector;
    this.callbacks = callbacks;
    this.roundGuard = new ConsensusRoundGuard();
    this.proposalsByRound = new Map();
    this.prevotesByRoundHash = new Map();
    this.precommitsByRoundHash = new Map();
    this.roundChangesByTarget = new Map();
    this.sentPrevoteRounds = new Set();
    this.sentPrecommitRounds = new Set();
    this.sentRoundChangeTargets = new Set();
    this.committedHeights = new Set();
    this.height = initialHeight;
    this.round = 0;
    this.voteLock = {
      height: initialHeight,
      round: 0,
      locked_round: null,
      locked_block_hash: null,
      valid_round: null,
      valid_block_hash: null,
    };
    this.lockedProposal = undefined;
    this.validRoundProof = undefined;
  }

  getHeight(): number {
    return this.height;
  }

  getRound(): number {
    return this.round;
  }

  getVoteLockState(): VoteLockState {
    return { ...this.voteLock };
  }

  getLockEvidence(): LockEvidence {
    const evidence: LockEvidence = {};
    if (this.lockedProposal) {
      evidence.locked_proposal = this.lockedProposal;
    }
    if (this.validRoundProof) {
      evidence.prevote_proof = this.validRoundProof.slice();
    }
    return evidence;
  }

  getCurrentProposer(): string {
    return selectRoundRobinProposer(this.validatorIds, this.height, this.round);
  }

  syncHeight(nextHeight: number): void {
    if (nextHeight <= this.height) {
      return;
    }
    this.height = nextHeight;
    this.round = 0;
    this.voteLock = {
      height: nextHeight,
      round: 0,
      locked_round: null,
      locked_block_hash: null,
      valid_round: null,
      valid_block_hash: null,
    };
    this.lockedProposal = undefined;
    this.validRoundProof = undefined;
  }

  async recoverConsensusState(): Promise<ConsensusRecoverySummary> {
    if (!this.consensusRepository) {
      return {
        recovered: false,
        height: this.height,
        round: this.round,
        recoveredVotes: [],
        retransmittedVotes: [],
        lockEvidence: this.getLockEvidence(),
      };
    }

    const persisted = await this.consensusRepository.loadState(this.validatorId);
    if (!persisted) {
      return {
        recovered: false,
        height: this.height,
        round: this.round,
        recoveredVotes: [],
        retransmittedVotes: [],
        lockEvidence: this.getLockEvidence(),
      };
    }

    if (persisted.height >= this.height) {
      this.height = persisted.height;
      this.round = persisted.round;
      this.voteLock = { ...persisted.vote_lock };
      this.lockedProposal = persisted.lock_evidence.locked_proposal;
      this.validRoundProof = persisted.lock_evidence.prevote_proof;

      if (this.lockedProposal) {
        const proposalKey = `${this.lockedProposal.height}:${this.lockedProposal.round}`;
        this.proposalsByRound.set(proposalKey, this.lockedProposal);
      }
      if (this.validRoundProof) {
        for (const proofVote of this.validRoundProof) {
          const bucketKey = `${proofVote.height}:${proofVote.round}:${proofVote.block_hash ?? "NIL"}`;
          let bucket = this.prevotesByRoundHash.get(bucketKey);
          if (!bucket) {
            bucket = new Map();
            this.prevotesByRoundHash.set(bucketKey, bucket);
          }
          bucket.set(proofVote.validator_id, proofVote);
        }
      }
    }

    const retransmittedVotes: DurableVoteRecord[] = [];
    for (const vote of persisted.votes) {
      if (!this.roundGuard.hasVoted(vote.height, vote.round, vote.stage, vote.validator_id)) {
        this.roundGuard.recordVote(
          vote.height,
          vote.round,
          vote.stage,
          vote.validator_id,
          vote.block_hash,
        );
      }
      const roundKey = `${vote.height}:${vote.round}`;
      if (vote.stage === "PREVOTE") {
        this.sentPrevoteRounds.add(roundKey);
      } else if (vote.stage === "PRECOMMIT") {
        this.sentPrecommitRounds.add(roundKey);
      } else if (vote.stage === "ROUND_CHANGE") {
        this.sentRoundChangeTargets.add(roundKey);
      }

      if (vote.delivery_state === "COMMITTED_LOCAL") {
        await this.dispatchVoteMessage(vote.message);
        const transmittedAt = new Date().toISOString();
        await this.consensusRepository.markVoteTransmitted(
          vote.validator_id,
          vote.height,
          vote.round,
          vote.stage,
          transmittedAt,
        );
        retransmittedVotes.push({
          ...vote,
          delivery_state: "TRANSMITTED",
          transmitted_at: transmittedAt,
        });
      }
    }

    return {
      recovered: true,
      height: this.height,
      round: this.round,
      recoveredVotes: persisted.votes,
      retransmittedVotes,
      lockEvidence: this.getLockEvidence(),
    };
  }

  async recordPeerAck(
    height: number,
    round: number,
    stage: ConsensusStage,
    peerId: string,
    ackedAt: string = new Date().toISOString(),
  ): Promise<void> {
    if (!this.consensusRepository) {
      return;
    }
    await this.consensusRepository.recordPeerAck(
      this.validatorId,
      height,
      round,
      stage,
      peerId,
      ackedAt,
    );
  }

  private async dispatchVoteMessage(message: ConsensusMessage): Promise<void> {
    if (message.stage === "PROPOSE") {
      await this.callbacks.onBroadcastProposal(message);
    } else if (message.stage === "PREVOTE") {
      await this.callbacks.onBroadcastPrevote(message);
    } else if (message.stage === "PRECOMMIT") {
      await this.callbacks.onBroadcastPrecommit(message);
    } else {
      await this.callbacks.onBroadcastRoundChange(message);
    }
  }

  private async persistAndDispatchSelfVote(
    message: ConsensusMessage,
    blockHash: string | null,
    nextVoteLock: VoteLockState,
    nextLockEvidence: LockEvidence,
    onAfterLocalCommit: () => Promise<void>,
  ): Promise<void> {
    const ctx = {
      validator_id: this.validatorId,
      height: message.height,
      round: message.round,
      stage: message.stage,
    };
    this.crashInjector?.("BEFORE_PERSIST", ctx);

    if (this.consensusRepository) {
      const committedAt = new Date().toISOString();
      const durableVote: DurableVoteRecord = {
        validator_id: this.validatorId,
        height: message.height,
        round: message.round,
        stage: message.stage,
        block_hash: blockHash,
        message,
        delivery_state: "COMMITTED_LOCAL",
        peer_acks: {},
        committed_at: committedAt,
      };
      await this.consensusRepository.commitVoteAndState({
        validator_id: this.validatorId,
        height: message.height,
        round: message.round,
        stage: message.stage,
        vote_lock: nextVoteLock,
        lock_evidence: nextLockEvidence,
        vote: durableVote,
        beforeCommitHook: this.crashInjector
          ? () => this.crashInjector?.("DURING_PERSIST", ctx)
          : undefined,
      });
    }

    this.voteLock = { ...nextVoteLock };
    this.lockedProposal = nextLockEvidence.locked_proposal;
    this.validRoundProof = nextLockEvidence.prevote_proof;

    await onAfterLocalCommit();

    this.crashInjector?.("AFTER_COMMIT_BEFORE_BROADCAST", ctx);
    await this.dispatchVoteMessage(message);

    if (this.consensusRepository) {
      await this.consensusRepository.markVoteTransmitted(
        this.validatorId,
        message.height,
        message.round,
        message.stage,
        new Date().toISOString(),
      );
    }
    this.crashInjector?.("AFTER_BROADCAST", ctx);
  }

  private verifyMessageSignature(msg: ConsensusMessage): void {
    const publicKey = this.registry.validator_public_keys[msg.validator_id];
    if (!publicKey) {
      throw new Error(`Unknown consensus validator "${msg.validator_id}".`);
    }
    if (isKeyRevoked(this.registry, msg.validator_id, this.revocationHook)) {
      throw new Error(`Consensus validator key "${msg.validator_id}" is revoked.`);
    }
    if (!verifyCanonicalSignature(unsignedMessageBody(msg), msg.signature_hex, publicKey)) {
      throw new Error(`Invalid consensus signature from "${msg.validator_id}".`);
    }
  }

  private signMessage<T extends ConsensusMessage>(unsigned: Omit<T, "signature_hex">): T {
    const signature_hex = signCanonicalPayload(unsigned, this.privateKeyPem);
    return {
      ...unsigned,
      signature_hex,
    } as T;
  }

  private validateProposedBlock(block: Block, expectedHeight: number): void {
    if (block.index !== expectedHeight) {
      throw new Error(`Proposed block index ${block.index} does not match height ${expectedHeight}.`);
    }
    const expectedPrevHash = this.callbacks.getExpectedPreviousHash(expectedHeight);
    if (block.previous_hash !== expectedPrevHash) {
      throw new Error(`Proposed block previous_hash mismatch at height ${expectedHeight}.`);
    }
    const recomputed = hashBlockBody(extractBlockHeaderBody(block));
    if (block.hash !== recomputed) {
      throw new Error("Proposed block hash does not match canonical header digest.");
    }
    const validatorCheck = verifyValidatorAuthority(
      this.registry,
      block.validator_id,
      extractBlockHeaderBody(block),
      block.validator_signature,
      this.revocationHook,
    );
    if (!validatorCheck.authorized) {
      throw new Error(validatorCheck.reason ?? "Invalid block validator signature.");
    }
    for (const tx of block.transactions) {
      const txCheck = verifyTransactionAuthority(
        this.registry,
        tx,
        this.revocationHook,
        expectedHeight,
      );
      if (!txCheck.authorized) {
        throw new Error(txCheck.reason ?? `Invalid transaction "${tx.tx_id}" in proposal.`);
      }
    }
    if (this.nonceStore) {
      const nonceCheck = this.nonceStore.validateBlockTransactions(block.transactions, {
        skipTimestampCheck: true,
      });
      if (!nonceCheck.valid) {
        throw new Error(nonceCheck.reason ?? "Proposed block failed nonce/replay validation.");
      }
    }
  }

  private hasValidPrevoteQuorumProof(
    height: number,
    validRound: number,
    blockHash: string,
    proof?: PrevoteMessage[],
  ): boolean {
    const localBucket = this.prevotesByRoundHash.get(`${height}:${validRound}:${blockHash}`);
    if (localBucket && hasQuorum(localBucket.size, this.validatorIds.length)) {
      return true;
    }
    if (!Array.isArray(proof) || proof.length === 0) {
      return false;
    }
    const verifiedSigners = new Set<string>();
    for (const vote of proof) {
      if (
        vote.stage !== "PREVOTE" ||
        vote.height !== height ||
        vote.round !== validRound ||
        vote.block_hash !== blockHash ||
        verifiedSigners.has(vote.validator_id)
      ) {
        continue;
      }
      try {
        this.verifyMessageSignature(vote);
        verifiedSigners.add(vote.validator_id);
      } catch {
        continue;
      }
    }
    return hasQuorum(verifiedSigners.size, this.validatorIds.length);
  }

  async createAndBroadcastProposal(block: Block, timestamp: string = new Date().toISOString()): Promise<ProposalMessage> {
    const expectedProposer = this.getCurrentProposer();
    if (this.validatorId !== expectedProposer) {
      throw new Error(`Validator "${this.validatorId}" is not proposer for height ${this.height}, round ${this.round}; expected "${expectedProposer}".`);
    }
    this.validateProposedBlock(block, this.height);

    const unsignedProposal: Omit<ProposalMessage, "signature_hex"> = {
      height: this.height,
      round: this.round,
      stage: "PROPOSE",
      validator_id: this.validatorId,
      timestamp,
      block_hash: block.hash,
      block,
      valid_round: this.voteLock.valid_round,
    };
    if (this.validRoundProof && this.voteLock.valid_block_hash === block.hash) {
      unsignedProposal.valid_round_proof = this.validRoundProof;
    }

    const proposal = this.signMessage<ProposalMessage>(unsignedProposal);

    await this.persistAndDispatchSelfVote(
      proposal,
      proposal.block_hash,
      this.voteLock,
      this.getLockEvidence(),
      async () => {
        await this.handleProposal(proposal);
      },
    );
    return proposal;
  }

  async handleProposal(proposal: ProposalMessage): Promise<void> {
    this.verifyMessageSignature(proposal);
    if (proposal.height !== this.height || proposal.round !== this.round) {
      return;
    }
    const expectedProposer = selectRoundRobinProposer(this.validatorIds, proposal.height, proposal.round);
    if (proposal.validator_id !== expectedProposer) {
      throw new Error(`Unexpected proposer "${proposal.validator_id}" for height ${proposal.height}, round ${proposal.round}.`);
    }
    this.roundGuard.recordVote(proposal.height, proposal.round, "PROPOSE", proposal.validator_id, proposal.block_hash);
    this.validateProposedBlock(proposal.block, proposal.height);

    const roundKey = `${proposal.height}:${proposal.round}`;
    this.proposalsByRound.set(roundKey, proposal);

    await this.tryFinalize(proposal.height, proposal.round, proposal.block_hash);
    if (this.committedHeights.has(proposal.height)) {
      return;
    }

    if (this.sentPrevoteRounds.has(roundKey)) {
      return;
    }
    this.sentPrevoteRounds.add(roundKey);

    const canVoteForProposal =
      this.voteLock.locked_block_hash === null ||
      this.voteLock.locked_block_hash === proposal.block_hash ||
      (proposal.valid_round !== null &&
        this.voteLock.locked_round !== null &&
        proposal.valid_round > this.voteLock.locked_round &&
        this.hasValidPrevoteQuorumProof(
          proposal.height,
          proposal.valid_round,
          proposal.block_hash,
          proposal.valid_round_proof,
        ));

    const prevote = this.signMessage<PrevoteMessage>({
      height: proposal.height,
      round: proposal.round,
      stage: "PREVOTE",
      validator_id: this.validatorId,
      timestamp: new Date().toISOString(),
      block_hash: canVoteForProposal ? proposal.block_hash : null,
    });

    await this.persistAndDispatchSelfVote(
      prevote,
      prevote.block_hash,
      this.voteLock,
      {
        locked_proposal: this.lockedProposal ?? proposal,
        prevote_proof: this.validRoundProof,
      },
      async () => {
        await this.handlePrevote(prevote);
      },
    );
  }

  private async tryFinalize(height: number, round: number, blockHash: string): Promise<void> {
    if (this.committedHeights.has(height)) {
      return;
    }
    const roundKey = `${height}:${round}`;
    const proposal = this.proposalsByRound.get(roundKey);
    if (!proposal || proposal.block_hash !== blockHash) {
      return;
    }
    const bucketKey = `${height}:${round}:${blockHash}`;
    const bucket = this.precommitsByRoundHash.get(bucketKey);
    if (!bucket || !hasQuorum(bucket.size, this.validatorIds.length)) {
      return;
    }
    this.committedHeights.add(height);
    const qc: QuorumCertificate = {
      height,
      round,
      block_hash: blockHash,
      precommits: Array.from(bucket.values()),
    };
    await this.callbacks.onCommit(proposal.block, qc);
    this.syncHeight(height + 1);
  }

  async handlePrevote(prevote: PrevoteMessage): Promise<void> {
    this.verifyMessageSignature(prevote);
    if (prevote.height < this.height) {
      return;
    }
    this.roundGuard.recordVote(
      prevote.height,
      prevote.round,
      "PREVOTE",
      prevote.validator_id,
      prevote.block_hash,
    );

    if (prevote.height !== this.height || prevote.round !== this.round) {
      return;
    }

    const bucketKey = `${prevote.height}:${prevote.round}:${prevote.block_hash ?? "NIL"}`;
    let bucket = this.prevotesByRoundHash.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      this.prevotesByRoundHash.set(bucketKey, bucket);
    }
    bucket.set(prevote.validator_id, prevote);

    const roundKey = `${prevote.height}:${prevote.round}`;
    if (this.sentPrecommitRounds.has(roundKey)) {
      return;
    }

    if (prevote.block_hash !== null && hasQuorum(bucket.size, this.validatorIds.length)) {
      this.sentPrecommitRounds.add(roundKey);
      const proof = Array.from(bucket.values());
      const nextVoteLock: VoteLockState = {
        height: this.height,
        round: this.round,
        locked_round: this.round,
        locked_block_hash: prevote.block_hash,
        valid_round: this.round,
        valid_block_hash: prevote.block_hash,
      };
      const proposalForRound = this.proposalsByRound.get(roundKey) ?? this.lockedProposal;
      const nextLockEvidence: LockEvidence = {
        locked_proposal: proposalForRound,
        prevote_proof: proof,
      };

      const precommit = this.signMessage<PrecommitMessage>({
        height: prevote.height,
        round: prevote.round,
        stage: "PRECOMMIT",
        validator_id: this.validatorId,
        timestamp: new Date().toISOString(),
        block_hash: prevote.block_hash,
      });

      await this.persistAndDispatchSelfVote(
        precommit,
        precommit.block_hash,
        nextVoteLock,
        nextLockEvidence,
        async () => {
          await this.handlePrecommit(precommit);
        },
      );
    }
  }

  async handlePrecommit(precommit: PrecommitMessage): Promise<void> {
    this.verifyMessageSignature(precommit);
    if (precommit.height < this.height || this.committedHeights.has(precommit.height)) {
      return;
    }
    this.roundGuard.recordVote(
      precommit.height,
      precommit.round,
      "PRECOMMIT",
      precommit.validator_id,
      precommit.block_hash,
    );

    if (precommit.height !== this.height || precommit.round !== this.round || precommit.block_hash === null) {
      return;
    }

    const bucketKey = `${precommit.height}:${precommit.round}:${precommit.block_hash}`;
    let bucket = this.precommitsByRoundHash.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      this.precommitsByRoundHash.set(bucketKey, bucket);
    }
    bucket.set(precommit.validator_id, precommit);
    await this.tryFinalize(precommit.height, precommit.round, precommit.block_hash);
  }

  async triggerRoundTimeout(
    timestamp: string = new Date().toISOString(),
    explicitTargetRound?: number,
  ): Promise<RoundChangeMessage> {
    const targetRound = explicitTargetRound ?? this.round + 1;
    const key = `${this.height}:${targetRound}`;
    this.sentRoundChangeTargets.add(key);
    const message = this.signMessage<RoundChangeMessage>({
      height: this.height,
      round: targetRound,
      stage: "ROUND_CHANGE",
      validator_id: this.validatorId,
      timestamp,
      prepared_round: this.voteLock.valid_round,
      prepared_block_hash: this.voteLock.valid_block_hash,
    });
    await this.persistAndDispatchSelfVote(
      message,
      message.prepared_block_hash,
      this.voteLock,
      this.getLockEvidence(),
      async () => {
        await this.handleRoundChange(message);
      },
    );
    return message;
  }

  async handleRoundChange(message: RoundChangeMessage): Promise<boolean> {
    this.verifyMessageSignature(message);
    if (message.height !== this.height || message.round <= this.round) {
      return false;
    }
    this.roundGuard.recordVote(
      message.height,
      message.round,
      "ROUND_CHANGE",
      message.validator_id,
      message.prepared_block_hash,
    );

    const key = `${message.height}:${message.round}`;
    let bucket = this.roundChangesByTarget.get(key);
    if (!bucket) {
      bucket = new Map();
      this.roundChangesByTarget.set(key, bucket);
    }
    bucket.set(message.validator_id, message);

    const fPlusOne = Math.floor((this.validatorIds.length - 1) / 3) + 1;
    if (
      bucket.size >= fPlusOne &&
      !this.sentRoundChangeTargets.has(key) &&
      !hasQuorum(bucket.size, this.validatorIds.length)
    ) {
      await this.triggerRoundTimeout(new Date().toISOString(), message.round);
      return this.round === message.round;
    }

    if (hasQuorum(bucket.size, this.validatorIds.length)) {
      this.round = message.round;
      this.voteLock = {
        ...this.voteLock,
        round: message.round,
      };
      return true;
    }
    return false;
  }
}
