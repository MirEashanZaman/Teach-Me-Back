# Permissioned Certificate Blockchain Node (Phase 1)

Self-hosted, permissioned certificate blockchain core written in TypeScript for Node.js. It provides deterministic canonical hashing, Ed25519 authority verification against a genesis registry, hash-linked persistence, and off-chain certificate tamper detection.

## Architecture

- `src/types.ts` — Explicit schemas for `CertificateHashInput`, `Transaction`, `Block`, `GenesisRegistry`, `CertificateRecord`, `RevocationRecord`, and `ChainRepository`.
- `src/canonical.ts` — Deterministic UTF-8 JSON serialization (lexicographically sorted keys, no extra whitespace), `>=16`-byte cryptographic salt generation/validation, and SHA-256 digest helpers.
- `src/crypto.ts` — Ed25519 keypair generation, canonical payload signing, and signature verification via `node:crypto`.
- `src/registry.ts` — Genesis block creation and authority checks validating validator, issuer, and dual-approver (`>=2` distinct approvers) signatures plus key revocation hooks against the genesis key set.
- `src/repository.ts` — Async `ChainRepository` interface compatible with PostgreSQL/SQLite, `POSTGRES_SCHEMA_SQL` DDL, and an atomic `JsonFileChainRepository` adapter for persistence across restarts.
- `src/chain.ts` — `CertificateBlockchain` managing chain initialization, reload-on-restart, block validation, certificate issuance/revocation, and off-chain verification returning `VALID`, `TAMPERED`, `REVOKED`, or `INVALID`.
- `src/verify-phase1.ts` — End-to-end Phase 1 verification script.

## Running Phase 1 Verification

Requires Node.js v22.18+ (tested on Node.js v24.x):

```bash
cd blockchain-cert-node
npm run verify:phase1
```

The script verifies:
1. Issuing a certificate with a `>=16`-byte random salt and canonical SHA-256 hash.
2. Appending a validator-signed block with issuer + dual-approver signatures and persisting to storage.
3. Rejecting short salts, unauthorized issuers, and single-approver transactions.
4. Reloading state from storage to simulate a node restart.
5. Confirming the valid off-chain certificate passes (`VALID`) and mutated field/salt copies are caught (`TAMPERED`).

## Security Notes

- **Non-Exportable Private Keys**: Production validator, issuer, and approver private keys must be generated and stored in hardware-backed keystores/HSMs or WebCrypto non-extractable keys so private keys cannot be exported.
- **Script-Injection Protection on Signing Pages**: Any browser-based signing or approval UI must enforce strict Content Security Policy (CSP), Subresource Integrity, and XSS defenses to protect signing pages against script injection.
- **mTLS for Peer Sync**: Node-to-node block replication and peer sync in multi-node deployments must use mutual TLS (mTLS) with pinned institutional certificates.
