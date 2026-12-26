import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";

export interface GeneratedCertBundle {
  certPem: string;
  keyPem: string;
  fingerprint256: string;
}

export interface Phase6PkiBundle {
  caCertPem: string;
  caKeyPem: string;
  validators: Record<string, GeneratedCertBundle>;
  peerCertFingerprints: Record<string, string>;
}

function encodeDerLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let buf = bytes;
  while (buf.length > 1 && buf[0] === 0x00 && (buf[1] & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, "utf8"));
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derName(commonName: string): Buffer {
  const cnAttr = derSequence([derOid("2.5.4.3"), derUtf8String(commonName)]);
  return derSequence([derSet([cnAttr])]);
}

function derExtension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (critical) {
    parts.push(derBoolean(true));
  }
  parts.push(derOctetString(valueDer));
  return derSequence(parts);
}

function derToPem(der: Buffer, label: string): string {
  const base64 = der.toString("base64");
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function buildX509Cert(options: {
  subjectCn: string;
  issuerCn: string;
  subjectPublicKeyDer: Buffer;
  issuerPrivateKeyPem: string;
  isCa: boolean;
  sanDns?: string[];
  sanIps?: string[];
}): string {
  const ed25519AlgId = derSequence([derOid("1.3.101.112")]);
  const serialBytes = randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes[0] === 0) {
    serialBytes[0] = 0x01;
  }

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  const extensions: Buffer[] = [];
  const basicConstraints = options.isCa
    ? derSequence([derBoolean(true)])
    : derSequence([]);
  extensions.push(derExtension("2.5.29.19", true, basicConstraints));

  if (options.isCa) {
    const keyUsage = derTag(0x03, Buffer.from([0x01, 0x06]));
    extensions.push(derExtension("2.5.29.15", true, keyUsage));
  } else {
    const keyUsage = derTag(0x03, Buffer.from([0x07, 0x80]));
    extensions.push(derExtension("2.5.29.15", true, keyUsage));
    const extKeyUsage = derSequence([
      derOid("1.3.6.1.5.5.7.3.1"),
      derOid("1.3.6.1.5.5.7.3.2"),
    ]);
    extensions.push(derExtension("2.5.29.37", false, extKeyUsage));

    const sanEntries: Buffer[] = [];
    for (const dns of options.sanDns ?? []) {
      sanEntries.push(derTag(0x82, Buffer.from(dns, "ascii")));
    }
    for (const ip of options.sanIps ?? []) {
      const octets = ip.split(".").map((part) => Number.parseInt(part, 10));
      sanEntries.push(derTag(0x87, Buffer.from(octets)));
    }
    if (sanEntries.length > 0) {
      extensions.push(derExtension("2.5.29.17", false, derSequence(sanEntries)));
    }
  }

  const tbsCertificate = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))),
    derInteger(serialBytes),
    ed25519AlgId,
    derName(options.issuerCn),
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    derName(options.subjectCn),
    options.subjectPublicKeyDer,
    derTag(0xa3, derSequence(extensions)),
  ]);

  const signature = sign(null, tbsCertificate, options.issuerPrivateKeyPem);
  const fullCertDer = derSequence([
    tbsCertificate,
    ed25519AlgId,
    derBitString(signature),
  ]);

  return derToPem(fullCertDer, "CERTIFICATE");
}

function computeCertFingerprint256(certPem: string): string {
  const x509 = new X509Certificate(certPem);
  if (x509.fingerprint256) {
    return x509.fingerprint256;
  }
  const digest = createHash("sha256").update(x509.raw).digest("hex").toUpperCase();
  return digest.match(/.{2}/g)?.join(":") ?? digest;
}

export function generatePhase6MtlsPki(validatorIds: readonly string[]): Phase6PkiBundle {
  const caKeys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const caCertPem = buildX509Cert({
    subjectCn: "campus-cert-root-ca",
    issuerCn: "campus-cert-root-ca",
    subjectPublicKeyDer: caKeys.publicKey,
    issuerPrivateKeyPem: caKeys.privateKey,
    isCa: true,
  });

  const validators: Record<string, GeneratedCertBundle> = {};
  const peerCertFingerprints: Record<string, string> = {};

  for (const validatorId of validatorIds) {
    const nodeKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const certPem = buildX509Cert({
      subjectCn: validatorId,
      issuerCn: "campus-cert-root-ca",
      subjectPublicKeyDer: nodeKeys.publicKey,
      issuerPrivateKeyPem: caKeys.privateKey,
      isCa: false,
      sanDns: ["localhost", validatorId],
      sanIps: ["127.0.0.1"],
    });
    const fingerprint256 = computeCertFingerprint256(certPem);
    validators[validatorId] = {
      certPem,
      keyPem: nodeKeys.privateKey,
      fingerprint256,
    };
    peerCertFingerprints[validatorId] = fingerprint256;
  }

  return {
    caCertPem,
    caKeyPem: caKeys.privateKey,
    validators,
    peerCertFingerprints,
  };
}
