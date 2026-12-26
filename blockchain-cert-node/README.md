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
- `src/webcrypto-client.ts` — Browser/WebCrypto ECDSA P-256 non-extractable key generation (`extractable: false`), SPKI/JWK public-key export, canonical signing/verification, and signing-page CSP/origin/XSS guards.
- `src/governance.ts` — Key registration, revocation, and lost-key recovery governance requiring `>=2` distinct active approvers, wired directly to key-revocation enforcement.
- `src/nonce-store.ts` — Monotonic per-signer nonce tracker, `tx_id` deduplication, timestamp freshness checks, and atomic JSON snapshot persistence.
- `src/consensus-types.ts` — Phase 3 IBFT/Tendermint-style PoA types for 4 validators (`Proposal`, `Prevote`, `Precommit`, `RoundChange`, vote-lock state, and one-vote-per-stage-per-round guard).
- `src/verify-phase2.ts` — End-to-end Phase 2 verification script.
- `src/consensus-engine.ts` — 4-validator IBFT/Tendermint-style PoA consensus state machine (`Proposal -> Prevote -> Precommit -> Commit`) with round-robin proposer `(height + round) % 4`, vote locking, `RoundChange` advancement, and double-vote rejection.
- `src/peer-transport.ts` — Authenticated HTTP/HTTPS peer sync endpoints (`/consensus/proposal`, `/consensus/prevote`, `/consensus/precommit`, `/consensus/round-change`, `/chain/status`, `/chain/blocks`) with mTLS configuration (`caCert`, `cert`, `key`, `requestCert`, `rejectUnauthorized`) plus a deterministic in-process mock transport for testing.
- `src/node.ts` — `CertificateNode` runtime combining blockchain persistence, governance revocation checks, nonce/replay protection, consensus engine, and peer catch-up sync.
- `src/verify-phase3.ts` — End-to-end Phase 3 4-validator consensus and sync verification script.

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

## Running Phase 2 Verification

```bash
cd blockchain-cert-node
npm run verify:phase2
```

Verifies non-extractable ECDSA P-256 signing/verification, CSP/origin/script-injection guards, dual-approval governance (rejecting single/duplicate approvals), immediate key revocation enforcement, lost-key recovery, monotonic nonce + replay protection across reload, and 4-validator consensus round guards.

## Running Phase 3 Verification

```bash
cd blockchain-cert-node
npm run verify:phase3
```

Spins up 4 validators over the deterministic in-process transport and verifies 4/4 finalization, 3/4 quorum with 1 validator offline, safe pause with 2 validators offline, timeout -> `RoundChange` recovery, double-vote/equivocation rejection, and missed-block catch-up sync when an offline validator rejoins.

## Security Notes

- **Non-Exportable Private Keys**: Production validator, issuer, and approver private keys must be generated and stored in hardware-backed keystores/HSMs or WebCrypto non-extractable keys so private keys cannot be exported.
- **Script-Injection Protection on Signing Pages**: Any browser-based signing or approval UI must enforce strict Content Security Policy (CSP), Subresource Integrity, and XSS defenses to protect signing pages against script injection.
- **mTLS for Peer Sync**: Node-to-node block replication and peer sync in multi-node deployments must use mutual TLS (mTLS) with pinned institutional certificates.
