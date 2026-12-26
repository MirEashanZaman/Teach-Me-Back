export interface CertificateHashInput {
  schema_version: string;
  record_id: string;
  student_ref: string;
  credential_type: string;
  program: string;
  issue_date: string;
  issuer_id: string;
  salt_hex: string;
}

export interface ApprovalSignature {
  approver_id: string;
  signature_hex: string;
}

export type TransactionType = "ISSUE_CERTIFICATE" | "REVOKE_CERTIFICATE";

export interface TransactionBody {
  tx_id: string;
  tx_type: TransactionType;
  timestamp: string;
  record_id: string;
  certificate_hash: string;
  issuer_id: string;
  nonce: number;
  revocation_reason?: string;
}

export interface Transaction extends TransactionBody {
  issuer_signature: string;
  approvals: ApprovalSignature[];
}

export interface GenesisRegistry {
  network_id: string;
  validator_public_keys: Record<string, string>;
  issuer_public_keys: Record<string, string>;
  approver_public_keys: Record<string, string>;
  required_approvals: number;
  revoked_key_ids: string[];
}

export interface BlockHeaderBody {
  index: number;
  timestamp: string;
  previous_hash: string;
  validator_id: string;
  transactions: Transaction[];
  genesis_registry?: GenesisRegistry;
}

export interface Block extends BlockHeaderBody {
  validator_signature: string;
  hash: string;
}

export interface CertificateRecord {
  record_id: string;
  certificate_hash: string;
  payload: CertificateHashInput;
  block_index: number;
  tx_id: string;
  issued_at: string;
}

export interface RevocationRecord {
  record_id: string;
  certificate_hash: string;
  revoked_by: string;
  reason: string;
  block_index: number;
  tx_id: string;
  revoked_at: string;
}

export type VerificationStatus = "VALID" | "TAMPERED" | "REVOKED" | "INVALID";

export interface VerificationResult {
  status: VerificationStatus;
  record_id: string;
  computed_hash: string | null;
  on_chain_hash: string | null;
  block_index: number | null;
  tx_id: string | null;
  reasons: string[];
}

export interface ChainValidationResult {
  valid: boolean;
  reasons: string[];
}

export interface ChainRepository {
  getBlocks(): Promise<Block[]>;
  appendBlock(block: Block): Promise<void>;
  saveCertificateRecord(record: CertificateRecord): Promise<void>;
  getCertificateRecord(recordId: string): Promise<CertificateRecord | null>;
  saveRevocationRecord(record: RevocationRecord): Promise<void>;
  getRevocationRecord(recordId: string): Promise<RevocationRecord | null>;
  getAllRevocationRecords(): Promise<RevocationRecord[]>;
}
