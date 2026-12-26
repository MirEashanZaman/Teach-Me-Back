import { signCanonicalPayload, verifyCanonicalSignature } from "./crypto.ts";
import type { KeyRevocationHook } from "./registry.ts";
import type { ApprovalSignature, GenesisRegistry } from "./types.ts";

export type KeyRole = "VALIDATOR" | "ISSUER" | "APPROVER";

export type GovernanceActionType = "REGISTER_KEY" | "REVOKE_KEY" | "RECOVER_KEY";

export interface GovernanceRequestBody {
  request_id: string;
  action: GovernanceActionType;
  role: KeyRole;
  key_id: string;
  public_key_pem?: string;
  replaced_key_id?: string;
  effective_height?: number;
  reason: string;
  requested_at: string;
}

export interface GovernanceProposal extends GovernanceRequestBody {
  approvals: ApprovalSignature[];
}

export interface GovernanceVerificationResult {
  approved: boolean;
  reason?: string;
}

export function extractGovernanceBody(proposal: GovernanceProposal): GovernanceRequestBody {
  const body: GovernanceRequestBody = {
    request_id: proposal.request_id,
    action: proposal.action,
    role: proposal.role,
    key_id: proposal.key_id,
    reason: proposal.reason,
    requested_at: proposal.requested_at,
  };
  if (proposal.public_key_pem !== undefined) {
    body.public_key_pem = proposal.public_key_pem;
  }
  if (proposal.replaced_key_id !== undefined) {
    body.replaced_key_id = proposal.replaced_key_id;
  }
  if (proposal.effective_height !== undefined) {
    body.effective_height = proposal.effective_height;
  }
  return body;
}

export function signGovernanceProposal(
  body: GovernanceRequestBody,
  approvers: Array<{ approver_id: string; privateKeyPem: string }>,
): GovernanceProposal {
  return {
    ...body,
    approvals: approvers.map((approver) => ({
      approver_id: approver.approver_id,
      signature_hex: signCanonicalPayload(body, approver.privateKeyPem),
    })),
  };
}

export class GovernanceRegistryState implements KeyRevocationHook {
  private readonly genesisRegistry: GenesisRegistry;
  private registry: GenesisRegistry;
  private readonly appliedRequestIds: Set<string>;
  private readonly history: GovernanceProposal[];
  private readonly revokedAtHeight: Map<string, number>;

  constructor(initialRegistry: GenesisRegistry) {
    this.genesisRegistry = {
      network_id: initialRegistry.network_id,
      validator_public_keys: { ...initialRegistry.validator_public_keys },
      issuer_public_keys: { ...initialRegistry.issuer_public_keys },
      approver_public_keys: { ...initialRegistry.approver_public_keys },
      required_approvals: Math.max(2, initialRegistry.required_approvals),
      revoked_key_ids: [...initialRegistry.revoked_key_ids],
    };
    this.registry = {
      network_id: initialRegistry.network_id,
      validator_public_keys: { ...initialRegistry.validator_public_keys },
      issuer_public_keys: { ...initialRegistry.issuer_public_keys },
      approver_public_keys: { ...initialRegistry.approver_public_keys },
      required_approvals: Math.max(2, initialRegistry.required_approvals),
      revoked_key_ids: [...initialRegistry.revoked_key_ids],
    };
    this.appliedRequestIds = new Set<string>();
    this.history = [];
    this.revokedAtHeight = new Map<string, number>();
    for (const revokedId of initialRegistry.revoked_key_ids) {
      this.revokedAtHeight.set(revokedId, 0);
    }
  }

  static replayFromGenesis(
    genesisRegistry: GenesisRegistry,
    history: readonly GovernanceProposal[],
  ): GovernanceRegistryState {
    const state = new GovernanceRegistryState(genesisRegistry);
    for (const proposal of history) {
      state.applyProposal(proposal);
    }
    return state;
  }

  private getRoleMap(role: KeyRole): Record<string, string> {
    if (role === "VALIDATOR") {
      return this.registry.validator_public_keys;
    }
    if (role === "ISSUER") {
      return this.registry.issuer_public_keys;
    }
    return this.registry.approver_public_keys;
  }

  isKeyRevoked(keyId: string): boolean {
    return this.registry.revoked_key_ids.includes(keyId);
  }

  isKeyRevokedAtHeight(keyId: string, blockHeight: number): boolean {
    const revokedHeight = this.revokedAtHeight.get(keyId);
    if (revokedHeight === undefined) {
      return false;
    }
    return blockHeight >= revokedHeight;
  }

  getRegistryAtHeight(blockHeight: number): GenesisRegistry {
    const snapshot: GenesisRegistry = {
      network_id: this.genesisRegistry.network_id,
      validator_public_keys: { ...this.genesisRegistry.validator_public_keys },
      issuer_public_keys: { ...this.genesisRegistry.issuer_public_keys },
      approver_public_keys: { ...this.genesisRegistry.approver_public_keys },
      required_approvals: this.genesisRegistry.required_approvals,
      revoked_key_ids: [...this.genesisRegistry.revoked_key_ids],
    };

    for (const proposal of this.history) {
      const effectiveHeight = proposal.effective_height ?? 0;
      if (effectiveHeight > blockHeight) {
        continue;
      }
      const roleMap =
        proposal.role === "VALIDATOR"
          ? snapshot.validator_public_keys
          : proposal.role === "ISSUER"
            ? snapshot.issuer_public_keys
            : snapshot.approver_public_keys;

      if (proposal.action === "REGISTER_KEY" && proposal.public_key_pem) {
        roleMap[proposal.key_id] = proposal.public_key_pem;
      } else if (proposal.action === "REVOKE_KEY") {
        if (!snapshot.revoked_key_ids.includes(proposal.key_id)) {
          snapshot.revoked_key_ids.push(proposal.key_id);
        }
      } else if (proposal.action === "RECOVER_KEY" && proposal.replaced_key_id && proposal.public_key_pem) {
        if (!snapshot.revoked_key_ids.includes(proposal.replaced_key_id)) {
          snapshot.revoked_key_ids.push(proposal.replaced_key_id);
        }
        roleMap[proposal.key_id] = proposal.public_key_pem;
      }
    }

    return snapshot;
  }

  isKeyActive(role: KeyRole, keyId: string): boolean {
    const roleMap = this.getRoleMap(role);
    return Boolean(roleMap[keyId]) && !this.isKeyRevoked(keyId);
  }

  getRegistrySnapshot(): GenesisRegistry {
    return {
      network_id: this.registry.network_id,
      validator_public_keys: { ...this.registry.validator_public_keys },
      issuer_public_keys: { ...this.registry.issuer_public_keys },
      approver_public_keys: { ...this.registry.approver_public_keys },
      required_approvals: this.registry.required_approvals,
      revoked_key_ids: [...this.registry.revoked_key_ids],
    };
  }

  getHistory(): GovernanceProposal[] {
    return this.history.slice();
  }

  verifyProposal(proposal: GovernanceProposal): GovernanceVerificationResult {
    if (this.appliedRequestIds.has(proposal.request_id)) {
      return {
        approved: false,
        reason: `Governance request "${proposal.request_id}" was already applied.`,
      };
    }

    const body = extractGovernanceBody(proposal);
    const required = Math.max(2, this.registry.required_approvals);
    const seenApprovers = new Set<string>();
    let validCount = 0;

    for (const approval of proposal.approvals) {
      if (seenApprovers.has(approval.approver_id)) {
        return {
          approved: false,
          reason: `Duplicate governance approval from "${approval.approver_id}".`,
        };
      }
      const approverKey = this.registry.approver_public_keys[approval.approver_id];
      if (!approverKey) {
        return {
          approved: false,
          reason: `Unknown governance approver "${approval.approver_id}".`,
        };
      }
      if (this.isKeyRevoked(approval.approver_id)) {
        return {
          approved: false,
          reason: `Approver key "${approval.approver_id}" is revoked.`,
        };
      }
      if (!verifyCanonicalSignature(body, approval.signature_hex, approverKey)) {
        return {
          approved: false,
          reason: `Invalid governance signature from "${approval.approver_id}".`,
        };
      }
      seenApprovers.add(approval.approver_id);
      validCount += 1;
    }

    if (validCount < required) {
      return {
        approved: false,
        reason: `Dual approval requires at least ${required} distinct approvers; received ${validCount}.`,
      };
    }

    return { approved: true };
  }

  applyProposal(proposal: GovernanceProposal): void {
    const verification = this.verifyProposal(proposal);
    if (!verification.approved) {
      throw new Error(verification.reason ?? "Governance proposal rejected.");
    }

    const roleMap = this.getRoleMap(proposal.role);

    if (proposal.action === "REGISTER_KEY") {
      if (!proposal.public_key_pem || proposal.public_key_pem.trim().length === 0) {
        throw new Error("REGISTER_KEY requires public_key_pem.");
      }
      if (roleMap[proposal.key_id]) {
        throw new Error(`Key "${proposal.key_id}" is already registered for role ${proposal.role}.`);
      }
      roleMap[proposal.key_id] = proposal.public_key_pem;
    } else if (proposal.action === "REVOKE_KEY") {
      if (!roleMap[proposal.key_id]) {
        throw new Error(`Cannot revoke unknown ${proposal.role} key "${proposal.key_id}".`);
      }
      if (proposal.role === "APPROVER") {
        const remainingActiveApprovers = Object.keys(this.registry.approver_public_keys).filter(
          (id) => id !== proposal.key_id && !this.isKeyRevoked(id),
        ).length;
        if (remainingActiveApprovers < this.registry.required_approvals) {
          throw new Error("Cannot revoke approver key below required_approvals quorum.");
        }
      }
      if (!this.isKeyRevoked(proposal.key_id)) {
        this.registry.revoked_key_ids.push(proposal.key_id);
        this.revokedAtHeight.set(proposal.key_id, proposal.effective_height ?? 0);
      }
    } else if (proposal.action === "RECOVER_KEY") {
      if (!proposal.replaced_key_id || !roleMap[proposal.replaced_key_id]) {
        throw new Error("RECOVER_KEY requires an existing replaced_key_id.");
      }
      if (!proposal.public_key_pem || proposal.public_key_pem.trim().length === 0) {
        throw new Error("RECOVER_KEY requires replacement public_key_pem.");
      }
      if (roleMap[proposal.key_id]) {
        throw new Error(`Replacement key "${proposal.key_id}" already exists.`);
      }
      if (!this.isKeyRevoked(proposal.replaced_key_id)) {
        this.registry.revoked_key_ids.push(proposal.replaced_key_id);
        this.revokedAtHeight.set(proposal.replaced_key_id, proposal.effective_height ?? 0);
      }
      roleMap[proposal.key_id] = proposal.public_key_pem;
    }

    this.appliedRequestIds.add(proposal.request_id);
    this.history.push(proposal);
  }
}
