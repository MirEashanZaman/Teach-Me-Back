import { canonicalSerialize, hashBlockBody } from "../src/canonical.ts";
import { selectRoundRobinProposer } from "../src/consensus-engine.ts";
import type { DurableVoteRecord, LockEvidence } from "../src/consensus-repository.ts";
import { hasQuorum, type ConsensusMessage, type VoteLockState } from "../src/consensus-types.ts";
import { verifyCanonicalSignature } from "../src/crypto.ts";
import { GovernanceRegistryState, type GovernanceProposal } from "../src/governance.ts";
import { extractBlockHeaderBody, isKeyRevoked, verifyValidatorAuthority } from "../src/registry.ts";
import type { GenesisRegistry } from "../src/types.ts";

export interface LockEvidenceVerificationResult {
  valid: boolean;
  reasons: string[];
  verifiedPrevoteSigners: string[];
}

export interface RetransmissionByteCheckResult {
  identical: boolean;
  reasons: string[];
}

function unsignedConsensusBody(message: ConsensusMessage): Record<string, unknown> {
  const { signature_hex: _sig, ...rest } = message;
  return rest;
}

export function verifyLockEvidenceIndependently(options: {
  voteLock: VoteLockState;
  lockEvidence: LockEvidence;
  genesisRegistry: GenesisRegistry;
  governanceHistory: readonly GovernanceProposal[];
  validatorIds: readonly string[];
}): LockEvidenceVerificationResult {
  const reasons: string[] = [];
  const verifiedSigners: string[] = [];

  if (options.voteLock.locked_block_hash === null || options.voteLock.locked_round === null) {
    return { valid: true, reasons: [], verifiedPrevoteSigners: [] };
  }

  const governance = GovernanceRegistryState.replayFromGenesis(
    options.genesisRegistry,
    options.governanceHistory,
  );
  const heightRegistry = governance.getRegistryAtHeight(options.voteLock.height);

  const proposal = options.lockEvidence.locked_proposal;
  if (!proposal) {
    reasons.push("Missing locked_proposal evidence for active VoteLockState.");
  } else {
    if (proposal.height !== options.voteLock.height) {
      reasons.push(`Locked proposal height ${proposal.height} != voteLock height ${options.voteLock.height}.`);
    }
    if (proposal.round !== options.voteLock.locked_round) {
      reasons.push(`Locked proposal round ${proposal.round} != locked_round ${options.voteLock.locked_round}.`);
    }
    if (proposal.block_hash !== options.voteLock.locked_block_hash) {
      reasons.push("Locked proposal block_hash does not match VoteLockState.locked_block_hash.");
    }
    const expectedProposer = selectRoundRobinProposer(
      options.validatorIds,
      proposal.height,
      proposal.round,
    );
    if (proposal.validator_id !== expectedProposer) {
      reasons.push(`Locked proposal validator "${proposal.validator_id}" != expected proposer "${expectedProposer}".`);
    }
    const proposerKey = heightRegistry.validator_public_keys[proposal.validator_id];
    if (!proposerKey || isKeyRevoked(heightRegistry, proposal.validator_id, governance, proposal.height)) {
      reasons.push(`Locked proposal signer "${proposal.validator_id}" is unknown or revoked at height ${proposal.height}.`);
    } else if (!verifyCanonicalSignature(unsignedConsensusBody(proposal), proposal.signature_hex, proposerKey)) {
      reasons.push("Locked proposal signature failed independent verification.");
    }

    const recomputedBlockHash = hashBlockBody(extractBlockHeaderBody(proposal.block));
    if (recomputedBlockHash !== proposal.block_hash) {
      reasons.push("Locked proposal block header digest does not match block_hash.");
    }
    const blockValidatorAuth = verifyValidatorAuthority(
      heightRegistry,
      proposal.block.validator_id,
      extractBlockHeaderBody(proposal.block),
      proposal.block.validator_signature,
      governance,
      proposal.height,
    );
    if (!blockValidatorAuth.authorized) {
      reasons.push(blockValidatorAuth.reason ?? "Locked proposal block validator signature invalid.");
    }
  }

  const prevotes = options.lockEvidence.prevote_proof;
  if (!Array.isArray(prevotes) || prevotes.length === 0) {
    reasons.push("Missing prevote_proof quorum evidence for active VoteLockState.");
  } else {
    const seen = new Set<string>();
    for (const prevote of prevotes) {
      if (
        prevote.stage !== "PREVOTE" ||
        prevote.height !== options.voteLock.height ||
        prevote.round !== options.voteLock.locked_round ||
        prevote.block_hash !== options.voteLock.locked_block_hash
      ) {
        reasons.push(`Prevote proof entry from "${prevote.validator_id}" has mismatched height/round/block_hash.`);
        continue;
      }
      if (seen.has(prevote.validator_id)) {
        reasons.push(`Duplicate prevote signer "${prevote.validator_id}" in prevote_proof.`);
        continue;
      }
      const key = heightRegistry.validator_public_keys[prevote.validator_id];
      if (!key || isKeyRevoked(heightRegistry, prevote.validator_id, governance, prevote.height)) {
        reasons.push(`Prevote proof signer "${prevote.validator_id}" is unknown or revoked.`);
        continue;
      }
      if (!verifyCanonicalSignature(unsignedConsensusBody(prevote), prevote.signature_hex, key)) {
        reasons.push(`Invalid prevote proof signature from "${prevote.validator_id}".`);
        continue;
      }
      seen.add(prevote.validator_id);
      verifiedSigners.push(prevote.validator_id);
    }

    if (!hasQuorum(verifiedSigners.length, options.validatorIds.length)) {
      reasons.push(
        `Prevote proof has only ${verifiedSigners.length}/${options.validatorIds.length} valid distinct signers; quorum requires 3.`,
      );
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    verifiedPrevoteSigners: verifiedSigners,
  };
}

export function assertByteIdenticalRetransmission(options: {
  committedRecord: DurableVoteRecord;
  retransmittedMessage: ConsensusMessage;
  signingInvocationsDuringRecovery: number;
}): RetransmissionByteCheckResult {
  const reasons: string[] = [];

  if (options.signingInvocationsDuringRecovery !== 0) {
    reasons.push(
      `Expected 0 signing invocations during recovery; observed ${options.signingInvocationsDuringRecovery}.`,
    );
  }

  const originalBytes = Buffer.from(canonicalSerialize(options.committedRecord.message), "utf8");
  const retransmittedBytes = Buffer.from(canonicalSerialize(options.retransmittedMessage), "utf8");
  if (Buffer.compare(originalBytes, retransmittedBytes) !== 0) {
    reasons.push("Retransmitted vote envelope bytes do not match committed canonical payload bytes.");
  }

  const origSigBytes = Buffer.from(options.committedRecord.message.signature_hex, "hex");
  const nextSigBytes = Buffer.from(options.retransmittedMessage.signature_hex, "hex");
  if (Buffer.compare(origSigBytes, nextSigBytes) !== 0) {
    reasons.push("Retransmitted signature bytes do not match committed signature bytes.");
  }

  if (options.committedRecord.validator_id !== options.retransmittedMessage.validator_id) {
    reasons.push("validator_id mismatch on retransmission.");
  }
  if (options.committedRecord.height !== options.retransmittedMessage.height) {
    reasons.push("height mismatch on retransmission.");
  }
  if (options.committedRecord.round !== options.retransmittedMessage.round) {
    reasons.push("round mismatch on retransmission.");
  }
  if (options.committedRecord.stage !== options.retransmittedMessage.stage) {
    reasons.push("stage mismatch on retransmission.");
  }

  return {
    identical: reasons.length === 0,
    reasons,
  };
}
