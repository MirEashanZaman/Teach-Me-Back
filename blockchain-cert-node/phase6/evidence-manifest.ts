import { execSync } from "node:child_process";
import { createHash, randomBytes, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_PHASE6_ARTIFACTS = [
  "process-logs.jsonl",
  "db-snapshots.json",
  "timeline.json",
  "summary.json",
] as const;

export interface ArtifactDigestEntry {
  filename: string;
  size_bytes: number;
  sha256: string;
}

export interface ExecutionMetadata {
  command: string;
  database_backend: string;
  transport: string;
  node_version: string;
  os_build: string;
  executed_at_utc: string;
}

export interface ReleaseGates {
  postgresql_16_validation: "pending" | "passed";
  external_security_audit: "pending" | "passed";
  real_student_credentials: "not authorized" | "authorized";
}

export interface EvidenceManifestUnsigned {
  manifest_version: "1.0.0";
  release_classification: "Controlled demonstration ready";
  source_revision: string;
  baseline_phases_1_to_5: string;
  execution: ExecutionMetadata;
  artifacts: ArtifactDigestEntry[];
  release_gates: ReleaseGates;
}

export interface ManifestSignature {
  key_id: string;
  algorithm: "Ed25519";
  signed_payload_sha256: string;
  value: string;
}

export interface EvidenceManifest extends EvidenceManifestUnsigned {
  signature: ManifestSignature;
}

export interface ManifestVerificationResult {
  valid: boolean;
  signed_payload_sha256: string;
  verified_artifacts: number;
  reasons: string[];
}

function jcsSerializeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("RFC 8785 (JCS) does not permit NaN or Infinity.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : jcsSerializeValue(item),
    );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const pairs: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry !== undefined) {
        pairs.push(`${JSON.stringify(key)}:${jcsSerializeValue(entry)}`);
      }
    }
    return `{${pairs.join(",")}}`;
  }
  throw new Error(`Unsupported value type for RFC 8785 (JCS): ${typeof value}`);
}

export function jcsCanonicalize(value: unknown): string {
  return jcsSerializeValue(value);
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function computePublicKeySha256(publicKeyPem: string | Buffer): string {
  const raw = typeof publicKeyPem === "string" ? Buffer.from(publicKeyPem, "utf8") : publicKeyPem;
  return sha256Hex(raw);
}

function isPathInsideDirectory(filePath: string, directoryPath: string): boolean {
  const rel = relative(resolve(directoryPath), resolve(filePath));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[a-zA-Z]:/.test(rel));
}

function resolveSourceRevision(): string {
  if (process.env.PHASE6_SOURCE_REVISION?.trim()) {
    return process.env.PHASE6_SOURCE_REVISION.trim();
  }
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim();
  } catch {
    return "unknown";
  }
}

export function collectPhase6ArtifactDigests(artifactDir: string): ArtifactDigestEntry[] {
  const entries: ArtifactDigestEntry[] = [];
  for (const filename of REQUIRED_PHASE6_ARTIFACTS) {
    const fullPath = join(artifactDir, filename);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing required Phase 6 artifact: ${filename}`);
    }
    const raw = readFileSync(fullPath);
    entries.push({
      filename,
      size_bytes: raw.byteLength,
      sha256: sha256Hex(raw),
    });
  }
  return entries;
}

export function sealEvidenceManifest(options: {
  artifactDir: string;
  keyId: string;
  privateKeyPem: string;
  sourceRevision?: string;
  baselinePhases1To5?: string;
  executedAtUtc?: string;
  outputPath?: string;
}): EvidenceManifest {
  const artifacts = collectPhase6ArtifactDigests(options.artifactDir);
  const summaryPath = join(options.artifactDir, "summary.json");
  const summaryRaw = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    db_mode?: string;
    pg_all_postgres_16?: boolean;
  };
  const databaseBackend =
    summaryRaw.db_mode === "postgresql-16" || summaryRaw.db_mode === "postgres"
      ? "postgresql-16"
      : (summaryRaw.db_mode ?? "sqlite-pg-compat");
  const pg16Passed =
    databaseBackend === "postgresql-16" && summaryRaw.pg_all_postgres_16 === true;

  const unsignedManifest: EvidenceManifestUnsigned = {
    manifest_version: "1.0.0",
    release_classification: "Controlled demonstration ready",
    source_revision: options.sourceRevision ?? resolveSourceRevision(),
    baseline_phases_1_to_5: options.baselinePhases1To5 ?? "verified-phase1-to-phase5-pass",
    execution: {
      command: "npm run verify:phase6",
      database_backend: databaseBackend,
      transport: "mTLS HTTPS (requestCert=true, rejectUnauthorized=true)",
      node_version: process.version,
      os_build: `${platform()} ${release()} (${arch()})`,
      executed_at_utc: options.executedAtUtc ?? new Date().toISOString(),
    },
    artifacts,
    release_gates: {
      postgresql_16_validation: pg16Passed ? "passed" : "pending",
      external_security_audit: "pending",
      real_student_credentials: "not authorized",
    },
  };

  const canonicalBytes = Buffer.from(jcsCanonicalize(unsignedManifest), "utf8");
  const signedPayloadSha256 = sha256Hex(canonicalBytes);
  const signatureBytes = sign(null, canonicalBytes, options.privateKeyPem);

  const manifest: EvidenceManifest = {
    ...unsignedManifest,
    signature: {
      key_id: options.keyId,
      algorithm: "Ed25519",
      signed_payload_sha256: signedPayloadSha256,
      value: signatureBytes.toString("base64"),
    },
  };

  const targetPath = options.outputPath ?? join(options.artifactDir, "evidence-manifest.json");
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tempPath, targetPath);

  return manifest;
}

export function verifyEvidenceManifest(options: {
  artifactDir: string;
  trustedPublicKeyPem: string;
  expectedPublicKeySha256?: string;
  manifestPath?: string;
  manifest?: EvidenceManifest;
  expectedKeyId?: string;
}): ManifestVerificationResult {
  const reasons: string[] = [];
  const actualPublicKeySha256 = computePublicKeySha256(options.trustedPublicKeyPem);

  if (options.expectedPublicKeySha256 !== undefined) {
    const normalizedExpected = options.expectedPublicKeySha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
      reasons.push("expectedPublicKeySha256 must be a valid 64-character lowercase hex SHA-256 digest.");
    } else if (actualPublicKeySha256 !== normalizedExpected) {
      reasons.push(
        `Trusted public key SHA-256 mismatch: expected ${normalizedExpected}, got ${actualPublicKeySha256}.`,
      );
    }
  }

  const manifest: EvidenceManifest =
    options.manifest ??
    (JSON.parse(
      readFileSync(options.manifestPath ?? join(options.artifactDir, "evidence-manifest.json"), "utf8"),
    ) as EvidenceManifest);

  if (manifest.manifest_version !== "1.0.0") {
    reasons.push(`Unsupported manifest_version "${String(manifest.manifest_version)}".`);
  }
  if (!manifest.signature || manifest.signature.algorithm !== "Ed25519") {
    reasons.push("Missing or unsupported manifest signature algorithm (expected Ed25519).");
  }
  if (options.expectedKeyId && manifest.signature?.key_id !== options.expectedKeyId) {
    reasons.push(
      `Signature key_id "${manifest.signature?.key_id}" does not match expected "${options.expectedKeyId}".`,
    );
  }

  const { signature, ...unsignedPart } = manifest;
  const canonicalBytes = Buffer.from(jcsCanonicalize(unsignedPart), "utf8");
  const computedPayloadSha256 = sha256Hex(canonicalBytes);

  if (signature?.signed_payload_sha256 !== computedPayloadSha256) {
    reasons.push("signed_payload_sha256 does not match RFC 8785 canonical manifest digest.");
  }

  let sigValid = false;
  try {
    const sigBuffer = Buffer.from(signature?.value ?? "", "base64");
    sigValid = verify(null, canonicalBytes, options.trustedPublicKeyPem, sigBuffer);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    reasons.push("Ed25519 signature verification failed against trusted public key.");
  }

  const manifestArtifactMap = new Map(
    (manifest.artifacts ?? []).map((entry) => [entry.filename, entry]),
  );
  let verifiedArtifacts = 0;

  for (const filename of REQUIRED_PHASE6_ARTIFACTS) {
    const declared = manifestArtifactMap.get(filename);
    if (!declared) {
      reasons.push(`Manifest is missing required artifact entry "${filename}".`);
      continue;
    }
    const fullPath = join(options.artifactDir, filename);
    if (!existsSync(fullPath)) {
      reasons.push(`Artifact file "${filename}" is missing from ${options.artifactDir}.`);
      continue;
    }
    const raw = readFileSync(fullPath);
    const actualSize = raw.byteLength;
    const actualHash = sha256Hex(raw);
    if (actualSize !== declared.size_bytes) {
      reasons.push(
        `Artifact "${filename}" size mismatch: expected ${declared.size_bytes} bytes, found ${actualSize}.`,
      );
      continue;
    }
    if (actualHash !== declared.sha256) {
      reasons.push(
        `Artifact "${filename}" SHA-256 mismatch: expected ${declared.sha256}, found ${actualHash}.`,
      );
      continue;
    }
    verifiedArtifacts += 1;
  }

  if (manifestArtifactMap.size !== REQUIRED_PHASE6_ARTIFACTS.length) {
    reasons.push(
      `Manifest declares ${manifestArtifactMap.size} artifacts; expected exactly ${REQUIRED_PHASE6_ARTIFACTS.length}.`,
    );
  }

  return {
    valid: reasons.length === 0,
    signed_payload_sha256: computedPayloadSha256,
    verified_artifacts: verifiedArtifacts,
    reasons,
  };
}

function resolveDefaultArtifactDir(): string {
  if (process.env.PHASE6_ARTIFACT_DIR?.trim()) {
    return resolve(process.env.PHASE6_ARTIFACT_DIR.trim());
  }
  const baseDir = resolve(process.cwd(), "phase6", "artifacts");
  if (!existsSync(baseDir)) {
    throw new Error("PHASE6_ARTIFACT_DIR is not set and phase6/artifacts does not exist. Run verify:phase6 first.");
  }
  const runs = readdirSync(baseDir)
    .filter((name) => name.startsWith("run-"))
    .map((name) => ({ name, mtime: statSync(join(baseDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (runs.length === 0) {
    throw new Error("No run-* directories found under phase6/artifacts. Run verify:phase6 first.");
  }
  return join(baseDir, runs[0].name);
}

function runCli(): void {
  const mode = process.argv[2];
  const artifactDir = resolveDefaultArtifactDir();

  if (mode === "seal") {
    const keyId = process.env.PHASE6_RELEASE_KEY_ID?.trim() || "offline-release-key-1";
    const privateKeyPath = process.env.PHASE6_RELEASE_PRIVATE_KEY_PATH?.trim();
    if (!privateKeyPath) {
      throw new Error(
        "PHASE6_RELEASE_PRIVATE_KEY_PATH is required to seal an evidence manifest. Automatic key generation is disabled.",
      );
    }
    if (!existsSync(privateKeyPath)) {
      throw new Error(`Release private key file does not exist or is unreadable: ${privateKeyPath}`);
    }
    const privateKeyPem = readFileSync(privateKeyPath, "utf8");
    if (!privateKeyPem.includes("BEGIN PRIVATE KEY")) {
      throw new Error(`Invalid Ed25519 PEM private key at ${privateKeyPath}.`);
    }

    const manifest = sealEvidenceManifest({
      artifactDir,
      keyId,
      privateKeyPem,
    });
    console.log(
      JSON.stringify(
        {
          action: "seal",
          artifact_dir: artifactDir,
          manifest_path: join(artifactDir, "evidence-manifest.json"),
          key_id: manifest.signature.key_id,
          signed_payload_sha256: manifest.signature.signed_payload_sha256,
          artifacts_sealed: manifest.artifacts.length,
          caveat:
            "Signature validity proves artifact integrity and signer authenticity only, not test correctness or PostgreSQL 16 readiness.",
        },
        null,
        2,
      ),
    );
    return;
  }

  if (mode === "verify") {
    const pubKeyPath = process.env.PHASE6_RELEASE_PUBLIC_KEY_PATH?.trim();
    const expectedPubKeySha256 = process.env.PHASE6_RELEASE_PUBLIC_KEY_SHA256?.trim().toLowerCase();

    if (!pubKeyPath) {
      throw new Error(
        "PHASE6_RELEASE_PUBLIC_KEY_PATH is required. Defaulting to a key inside the evidence bundle directory is disabled.",
      );
    }
    if (!expectedPubKeySha256 || !/^[0-9a-f]{64}$/.test(expectedPubKeySha256)) {
      throw new Error(
        "PHASE6_RELEASE_PUBLIC_KEY_SHA256 is required and must be a 64-character hex SHA-256 fingerprint.",
      );
    }
    if (!existsSync(pubKeyPath)) {
      throw new Error(`Trusted public key not found at ${pubKeyPath}.`);
    }
    if (
      isPathInsideDirectory(pubKeyPath, artifactDir) &&
      process.env.PHASE6_ALLOW_BUNDLE_KEY_WITH_PIN !== "1"
    ) {
      throw new Error(
        "Refusing unpinned bundle-local public key. Supply an independently distributed out-of-band key path (or set PHASE6_ALLOW_BUNDLE_KEY_WITH_PIN=1 alongside the pinned SHA-256 fingerprint for legacy bundles).",
      );
    }

    const trustedPublicKeyPem = readFileSync(pubKeyPath, "utf8");
    const result = verifyEvidenceManifest({
      artifactDir,
      trustedPublicKeyPem,
      expectedPublicKeySha256: expectedPubKeySha256,
      expectedKeyId: process.env.PHASE6_RELEASE_KEY_ID?.trim() || undefined,
    });
    console.log(
      JSON.stringify(
        {
          action: "verify",
          artifact_dir: artifactDir,
          public_key_sha256: computePublicKeySha256(trustedPublicKeyPem),
          ...result,
          caveat:
            "Signature validity proves artifact integrity and signer authenticity only, not test correctness or PostgreSQL 16 readiness.",
        },
        null,
        2,
      ),
    );
    if (!result.valid) {
      process.exit(1);
    }
    return;
  }

  throw new Error("Usage: node phase6/evidence-manifest.ts <seal|verify>");
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runCli();
}
