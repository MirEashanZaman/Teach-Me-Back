import { generateKeyPairSync, sign, verify } from "node:crypto";
import { canonicalSerialize } from "./canonical.ts";

export interface Ed25519KeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

export function signCanonicalPayload(payload: unknown, privateKeyPem: string): string {
  const message = Buffer.from(canonicalSerialize(payload), "utf8");
  return sign(null, message, privateKeyPem).toString("hex");
}

export function verifyCanonicalSignature(
  payload: unknown,
  signatureHex: string,
  publicKeyPem: string,
): boolean {
  if (!/^[0-9a-fA-F]+$/.test(signatureHex) || signatureHex.length % 2 !== 0) {
    return false;
  }
  try {
    const message = Buffer.from(canonicalSerialize(payload), "utf8");
    const signature = Buffer.from(signatureHex, "hex");
    return verify(null, message, publicKeyPem, signature);
  } catch {
    return false;
  }
}
