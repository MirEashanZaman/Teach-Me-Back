import { canonicalSerialize } from "./canonical.ts";

export interface SigningPageSecurityPolicy {
  allowedOrigins: string[];
  connectSrc: string[];
  scriptNonce?: string;
}

export const SIGNING_PAGE_SECURITY_CHECKLIST: readonly string[] = [
  "Generate ECDSA P-256 private keys with extractable: false so private key material cannot be exported.",
  "Serve signing pages with a strict Content-Security-Policy (no unsafe-inline, no unsafe-eval, frame-ancestors none).",
  "Verify window.location.origin against an explicit institutional allowlist before unlocking signing actions.",
  "Sanitize and reject any script tags, event handlers, or control characters in certificate fields before canonical signing.",
];

function resolveSubtleCrypto(subtle?: SubtleCrypto): SubtleCrypto {
  const target = subtle ?? globalThis.crypto?.subtle;
  if (!target) {
    throw new Error("Web Crypto SubtleCrypto API is not available in this runtime.");
  }
  return target;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hexadecimal signature encoding.");
  }
  const buffer = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const decoded = Buffer.from(base64, "base64");
  const buffer = new ArrayBuffer(decoded.byteLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(decoded);
  return bytes;
}

export async function generateNonExtractableEcdsaKeyPair(
  subtle?: SubtleCrypto,
): Promise<CryptoKeyPair> {
  const api = resolveSubtleCrypto(subtle);
  const keyPair = await api.generateKey(
    {
      name: "ECDSA",
      namedCurve: "P-256",
    },
    false,
    ["sign", "verify"],
  );
  if (keyPair.privateKey.extractable) {
    throw new Error("Generated private key must be non-extractable.");
  }
  return keyPair;
}

export async function exportPublicKeySpkiBase64(
  publicKey: CryptoKey,
  subtle?: SubtleCrypto,
): Promise<string> {
  const api = resolveSubtleCrypto(subtle);
  const exported = await api.exportKey("spki", publicKey);
  return bytesToBase64(new Uint8Array(exported));
}

export async function exportPublicKeyJwk(
  publicKey: CryptoKey,
  subtle?: SubtleCrypto,
): Promise<JsonWebKey> {
  const api = resolveSubtleCrypto(subtle);
  return api.exportKey("jwk", publicKey);
}

export async function importPublicKeyFromSpkiBase64(
  spkiBase64: string,
  subtle?: SubtleCrypto,
): Promise<CryptoKey> {
  const api = resolveSubtleCrypto(subtle);
  return api.importKey(
    "spki",
    base64ToBytes(spkiBase64),
    {
      name: "ECDSA",
      namedCurve: "P-256",
    },
    true,
    ["verify"],
  );
}

export async function importPublicKeyFromJwk(
  jwk: JsonWebKey,
  subtle?: SubtleCrypto,
): Promise<CryptoKey> {
  const api = resolveSubtleCrypto(subtle);
  return api.importKey(
    "jwk",
    jwk,
    {
      name: "ECDSA",
      namedCurve: "P-256",
    },
    true,
    ["verify"],
  );
}

export async function signCanonicalPayloadEcdsa(
  payload: unknown,
  privateKey: CryptoKey,
  subtle?: SubtleCrypto,
): Promise<string> {
  if (privateKey.extractable) {
    throw new Error("Refusing to sign with an extractable private key.");
  }
  const api = resolveSubtleCrypto(subtle);
  const canonical = canonicalSerialize(payload);
  const encoded = new TextEncoder().encode(canonical);
  const signatureBuffer = await api.sign(
    {
      name: "ECDSA",
      hash: { name: "SHA-256" },
    },
    privateKey,
    encoded,
  );
  return bytesToHex(new Uint8Array(signatureBuffer));
}

export async function verifyCanonicalSignatureEcdsa(
  payload: unknown,
  signatureHex: string,
  publicKey: CryptoKey,
  subtle?: SubtleCrypto,
): Promise<boolean> {
  const api = resolveSubtleCrypto(subtle);
  let signatureBytes: Uint8Array<ArrayBuffer>;
  try {
    signatureBytes = hexToBytes(signatureHex);
  } catch {
    return false;
  }
  const canonical = canonicalSerialize(payload);
  const encoded = new TextEncoder().encode(canonical);
  try {
    return await api.verify(
      {
        name: "ECDSA",
        hash: { name: "SHA-256" },
      },
      publicKey,
      signatureBytes,
      encoded,
    );
  } catch {
    return false;
  }
}

export function buildSigningPageCspHeader(policy: SigningPageSecurityPolicy): string {
  if (policy.scriptNonce !== undefined && !/^[A-Za-z0-9+/=_-]{16,128}$/.test(policy.scriptNonce)) {
    throw new Error("Invalid CSP scriptNonce format.");
  }
  const validatedConnectSrc: string[] = [];
  for (const src of policy.connectSrc) {
    if (/[;\r\n\s]/.test(src)) {
      throw new Error(`Invalid CSP connectSrc entry "${src}".`);
    }
    let parsed: URL;
    try {
      parsed = new URL(src);
    } catch {
      throw new Error(`CSP connectSrc entry "${src}" must be a valid https:// origin.`);
    }
    if (parsed.protocol !== "https:" || parsed.origin !== src) {
      throw new Error(`CSP connectSrc entry "${src}" must be a strict https:// origin.`);
    }
    validatedConnectSrc.push(parsed.origin);
  }
  const scriptSrc = policy.scriptNonce
    ? `'self' 'nonce-${policy.scriptNonce}'`
    : "'self'";
  const connectSources = validatedConnectSrc.length > 0 ? validatedConnectSrc.join(" ") : "'self'";
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self'",
    `connect-src ${connectSources}`,
    "img-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function assertTrustedSigningOrigin(
  currentOrigin: string,
  allowedOrigins: string[],
): void {
  const normalized = currentOrigin.trim().toLowerCase();
  const allowed = allowedOrigins.map((origin) => origin.trim().toLowerCase());
  if (!normalized || !allowed.includes(normalized)) {
    throw new Error(`Untrusted signing origin "${currentOrigin}".`);
  }
}

export function assertCleanSigningInput(value: string, fieldName: string): void {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
    throw new Error(`Field "${fieldName}" contains forbidden control characters.`);
  }
  if (/[<>]/.test(value)) {
    throw new Error(`Field "${fieldName}" contains forbidden angle-bracket markup.`);
  }
  if (/javascript:|data:\s*text\/html|\bon[a-z]+\s*=/i.test(value)) {
    throw new Error(`Field "${fieldName}" contains forbidden script-injection markup.`);
  }
}
