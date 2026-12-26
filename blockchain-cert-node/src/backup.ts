import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalSerialize } from "./canonical.ts";
import { CertificateBlockchain } from "./chain.ts";
import { verifyCheckpointAgainstChain, type SignedCheckpoint } from "./checkpoint.ts";
import { GovernanceRegistryState, type GovernanceProposal } from "./governance.ts";
import { NonceStore, type NonceStoreSnapshot } from "./nonce-store.ts";
import type {
  Block,
  CertificateRecord,
  ChainRepository,
  GenesisRegistry,
  RevocationRecord,
} from "./types.ts";

export interface BackupPayload {
  version: string;
  exported_at: string;
  blocks: Block[];
  certificates: CertificateRecord[];
  revocations: RevocationRecord[];
  governance_registry: GenesisRegistry;
  governance_history: GovernanceProposal[];
  nonce_snapshot: NonceStoreSnapshot;
  latest_checkpoint?: SignedCheckpoint;
}

export interface EncryptedBackupEnvelope {
  version: string;
  algorithm: "aes-256-gcm";
  kdf: "scrypt";
  salt_hex: string;
  iv_hex: string;
  auth_tag_hex: string;
  ciphertext_hex: string;
}

export interface RestoredBackupState {
  blockchain: CertificateBlockchain;
  governance: GovernanceRegistryState;
  nonceStore: NonceStore;
  payload: BackupPayload;
}

export function exportEncryptedBackup(
  payload: BackupPayload,
  passphrase: string,
  outputFilePath?: string,
): EncryptedBackupEnvelope {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Backup passphrase must be at least 8 characters.");
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(canonicalSerialize(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const envelope: EncryptedBackupEnvelope = {
    version: "1.0.0",
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    salt_hex: salt.toString("hex"),
    iv_hex: iv.toString("hex"),
    auth_tag_hex: authTag.toString("hex"),
    ciphertext_hex: encrypted.toString("hex"),
  };

  if (outputFilePath) {
    const dir = dirname(outputFilePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${outputFilePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(envelope, null, 2), "utf8");
    renameSync(tempPath, outputFilePath);
  }

  return envelope;
}

export function decryptEncryptedBackup(
  envelopeOrPath: EncryptedBackupEnvelope | string,
  passphrase: string,
): BackupPayload {
  const envelope: EncryptedBackupEnvelope =
    typeof envelopeOrPath === "string"
      ? (JSON.parse(readFileSync(envelopeOrPath, "utf8")) as EncryptedBackupEnvelope)
      : envelopeOrPath;

  if (envelope.algorithm !== "aes-256-gcm" || envelope.kdf !== "scrypt") {
    throw new Error("Unsupported encrypted backup envelope format.");
  }

  const salt = Buffer.from(envelope.salt_hex, "hex");
  const iv = Buffer.from(envelope.iv_hex, "hex");
  const authTag = Buffer.from(envelope.auth_tag_hex, "hex");
  const ciphertext = Buffer.from(envelope.ciphertext_hex, "hex");
  const key = scryptSync(passphrase, salt, 32);

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8")) as BackupPayload;
  } catch {
    throw new Error("Failed to decrypt backup: wrong passphrase or corrupted ciphertext.");
  }
}

export async function restoreEncryptedBackup(
  envelopeOrPath: EncryptedBackupEnvelope | string,
  passphrase: string,
  targetRepository: ChainRepository,
  expectedCheckpoint?: SignedCheckpoint,
  nonceFilePath?: string,
): Promise<RestoredBackupState> {
  const payload = decryptEncryptedBackup(envelopeOrPath, passphrase);

  const existingBlocks = await targetRepository.getBlocks();
  if (existingBlocks.length > 0) {
    throw new Error("Target repository must be empty before restoring a backup.");
  }

  for (const block of payload.blocks) {
    await targetRepository.appendBlock(block);
  }
  for (const cert of payload.certificates) {
    await targetRepository.saveCertificateRecord(cert);
  }
  for (const revocation of payload.revocations) {
    await targetRepository.saveRevocationRecord(revocation);
  }

  const governance = new GovernanceRegistryState(payload.governance_registry);
  const blockchain = await CertificateBlockchain.load(targetRepository, governance);
  const nonceStore = NonceStore.fromSnapshot(payload.nonce_snapshot, nonceFilePath);

  const checkpointToCheck = expectedCheckpoint ?? payload.latest_checkpoint;
  if (checkpointToCheck) {
    const checkpointResult = verifyCheckpointAgainstChain(
      checkpointToCheck,
      blockchain,
      governance,
    );
    if (!checkpointResult.valid) {
      throw new Error(
        `Restored chain failed checkpoint verification: ${checkpointResult.reasons.join(" ")}`,
      );
    }
  }

  return {
    blockchain,
    governance,
    nonceStore,
    payload,
  };
}
