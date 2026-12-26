import { createHash, randomBytes } from "node:crypto";
import type { BlockHeaderBody, CertificateHashInput, TransactionBody } from "./types.ts";

export const MIN_SALT_BYTES = 16;

function normalizeForCanonical(value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical serialization does not allow non-finite numbers.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonical(item));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = normalizeForCanonical(entry);
      }
    }
    return sorted;
  }
  throw new Error(`Unsupported value type for canonical serialization: ${typeof value}`);
}

export function canonicalSerialize(value: unknown): string {
  return JSON.stringify(normalizeForCanonical(value));
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : value)
    .digest("hex");
}

export function generateSaltHex(byteLength: number = MIN_SALT_BYTES): string {
  if (!Number.isInteger(byteLength) || byteLength < MIN_SALT_BYTES) {
    throw new Error(`Salt length must be an integer >= ${MIN_SALT_BYTES} bytes.`);
  }
  return randomBytes(byteLength).toString("hex");
}

export function validateSaltHex(saltHex: string): void {
  if (typeof saltHex !== "string" || saltHex.length < MIN_SALT_BYTES * 2 || saltHex.length % 2 !== 0) {
    throw new Error(`salt_hex must be a valid hex string of at least ${MIN_SALT_BYTES} bytes.`);
  }
  if (!/^[0-9a-fA-F]+$/.test(saltHex)) {
    throw new Error("salt_hex must contain only hexadecimal characters.");
  }
}

export function validateCertificateHashInput(input: CertificateHashInput): void {
  const requiredFields: Array<keyof CertificateHashInput> = [
    "schema_version",
    "record_id",
    "student_ref",
    "credential_type",
    "program",
    "issue_date",
    "issuer_id",
    "salt_hex",
  ];
  for (const field of requiredFields) {
    const value = input[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`CertificateHashInput field "${field}" must be a non-empty string.`);
    }
  }
  validateSaltHex(input.salt_hex);
}

export function hashCertificatePayload(input: CertificateHashInput): string {
  validateCertificateHashInput(input);
  const canonicalPayload: CertificateHashInput = {
    schema_version: input.schema_version,
    record_id: input.record_id,
    student_ref: input.student_ref,
    credential_type: input.credential_type,
    program: input.program,
    issue_date: input.issue_date,
    issuer_id: input.issuer_id,
    salt_hex: input.salt_hex.toLowerCase(),
  };
  return sha256Hex(canonicalSerialize(canonicalPayload));
}

export function hashTransactionBody(body: TransactionBody): string {
  return sha256Hex(canonicalSerialize(body));
}

export function hashBlockBody(body: BlockHeaderBody): string {
  return sha256Hex(canonicalSerialize(body));
}
