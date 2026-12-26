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
- `src/postgres-repository.ts` — `PostgresChainRepository` implementing `ChainRepository` against `POSTGRES_SCHEMA_SQL` with transactional `BEGIN / COMMIT / ROLLBACK` block + transaction writes.
- `src/checkpoint.ts` — `CheckpointService` for signed JSONL block-hash checkpoints and `verifyCheckpointAgainstChain` to detect historical rewrites.
- `src/backup.ts` — AES-256-GCM + `scrypt` encrypted backup/restore utilities verifying chain integrity and checkpoint alignment after restore.
- `src/verify-phase4.ts` — End-to-end Phase 4 lifecycle, revocation/replacement, backup/restore, and Postgres transactional drill.
- `src/consensus-repository.ts` — Durable `ConsensusStateRepository` interface, `PostgresConsensusRepository` (`POSTGRES_CONSENSUS_SCHEMA_SQL` with `PRIMARY KEY (validator_id, height, round, stage)`), and atomic `JsonFileConsensusRepository` persisting votes, `VoteLockState`, `LockEvidence`, and three-state delivery tracking (`COMMITTED_LOCAL` -> `TRANSMITTED` -> `PEER_ACKED`).
- `src/verify-phase5.ts` — Crash-injection and startup-recovery verification script across all four crash points (`BEFORE_PERSIST`, `DURING_PERSIST`, `AFTER_COMMIT_BEFORE_BROADCAST`, `AFTER_BROADCAST`).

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

## Running Phase 4 Verification

```bash
cd blockchain-cert-node
npm run verify:phase4
```

Verifies the full 4-validator issuance lifecycle, signed JSONL checkpoint export, AES-256-GCM encrypted backup + wipe/restore + checkpoint alignment, student bundle `VALID` vs `TAMPERED` checks, certificate revocation + replacement (`REVOKED` vs `VALID`), corrupted/wrong-passphrase backup rejection, and PostgreSQL transactional `BEGIN / COMMIT / ROLLBACK`.

## Running Phase 5 Verification (Consensus Crash Recovery)

```bash
cd blockchain-cert-node
npm run verify:phase5
```

Verifies durable commit-before-broadcast across all four crash points (`BEFORE_PERSIST`, `DURING_PERSIST`, `AFTER_COMMIT_BEFORE_BROADCAST`, `AFTER_BROADCAST`), three-state vote delivery tracking (`COMMITTED_LOCAL` -> `TRANSMITTED` -> `PEER_ACKED`), startup recovery (`recoverConsensusState()`) reconstructing `VoteLockState` and `LockEvidence` (`locked_proposal` + `prevote_proof`), re-transmission of `COMMITTED_LOCAL` votes without re-signing, and unique `(validator_id, height, round, stage)` constraints preventing conflicting votes across restarts.

> **Pre-Pilot Gate:** Before live campus production issuance, complete multi-process integration testing across **4 independent OS processes** backed by **live PostgreSQL** instances with mTLS peer sync, followed by an **external security review**.

## Running Phase 6 Verification (4-Process mTLS & Fault Suite)

```bash
cd blockchain-cert-node
npm run verify:phase6
```

- Launches **4 independent OS Node.js validator processes** over real mutual-TLS HTTPS (`requestCert: true`, `rejectUnauthorized: true`, CN + SHA-256 fingerprint pinning), each with its own SQL database instance (`phase6/docker-compose.yml` provides 4 PostgreSQL 16 containers via `PHASE6_PG_URLS`; when `PHASE6_PG_URLS` is unset, it uses per-validator `node:sqlite` WAL databases executing the PostgreSQL DDL).
- Captures structured audit artifacts (`process-logs.jsonl`, `db-snapshots.json`, `timeline.json`, `summary.json`) into `PHASE6_ARTIFACT_DIR` (defaults to `phase6/artifacts/run-<timestamp>`).
- Verifies 4/4 mTLS finalization, delayed peer acks, SQL primary-key duplicate-vote rejection, DB connection-loss rollback, network partition + catch-up sync, `SIGKILL` + restart with byte-identical retransmission (zero signing invocations on recovery), independent lock-evidence re-verification from genesis/height-anchored governance, restart-during-recovery, and concurrent recovery workers.

> **Disclaimer:** Passing Phase 6 validates the tested distributed infrastructure conditions only and does not constitute full production security certification.

### Sealing & Verifying Phase 6 Evidence Manifests (RFC 8785 / JCS)

1. Run `npm run verify:phase6` to generate a frozen artifact directory (`PHASE6_ARTIFACT_DIR` or `phase6/artifacts/run-<timestamp>`).
2. Confirm all four required artifacts exist: `process-logs.jsonl`, `db-snapshots.json`, `timeline.json`, and `summary.json`.
3. Provision or point to an offline Ed25519 release signing key (`PHASE6_RELEASE_PRIVATE_KEY_PATH` and `PHASE6_RELEASE_KEY_ID`).
4. Run `npm run seal:phase6` to compute exact byte sizes and SHA-256 digests, canonicalize the unsigned manifest per **RFC 8785 (JCS)** (with `signature` omitted), and write `evidence-manifest.json`.
5. Publish `evidence-manifest.json` alongside the four frozen artifacts and distribute the trusted Ed25519 public key out-of-band.
6. Verify integrity anytime with `PHASE6_RELEASE_PUBLIC_KEY_PATH=<pub.pem> npm run verify:manifest6`.
7. Reject the bundle if any artifact byte size, SHA-256 digest, `signed_payload_sha256`, or Ed25519 signature check fails.

> **Caveat:** A valid manifest signature proves artifact integrity and signer authenticity only; it does **not** prove test correctness, PostgreSQL 16 validation readiness, or authorization for real student credentials.

### Live PostgreSQL 16 Validation Pass

1. Start 4 isolated PostgreSQL 16 instances with distinct credentials and volumes:
   ```bash
   docker compose -f phase6/docker-compose.yml up -d
   ```
2. Install the PostgreSQL client driver (`npm install pg` inside `blockchain-cert-node/`).
3. Export the 4 isolated connection strings, strict PG mode, and a dedicated output directory (never overwriting SQLite WAL manifests):
   ```powershell
   $env:PHASE6_REQUIRE_PG = "1"
   $env:PHASE6_PG_URLS = "postgres://certnode_v0:certnode_v0_phase6_isolated@127.0.0.1:54320/cert_validator_0,postgres://certnode_v1:certnode_v1_phase6_isolated@127.0.0.1:54321/cert_validator_1,postgres://certnode_v2:certnode_v2_phase6_isolated@127.0.0.1:54322/cert_validator_2,postgres://certnode_v3:certnode_v3_phase6_isolated@127.0.0.1:54323/cert_validator_3"
   $env:PHASE6_ARTIFACT_DIR = "phase6/artifacts/postgres-run"
   ```
4. Run strict preflight (fails loudly if any instance is missing, duplicated, or unreachable — never silently falling back to `node:sqlite`):
   ```bash
   npm run preflight:pg6
   ```
5. Run the 4-process suite, seal a dedicated `postgres-run/evidence-manifest.json` (`database_backend: "postgresql-16"`), and verify it:
   ```bash
   npm run verify:phase6
   npm run seal:phase6
   npm run verify:manifest6
   ```
6. **Remaining Pre-Production Gate:** Even after `postgresql_16_validation` passes, an **external security audit** is still required before authorizing real student credentials.

## Campus Deployment & Operations Checklist

- **HTTPS/TLS for Signing Pages**: Serve all browser-based Web Crypto signing/approval pages strictly over HTTPS with strict CSP headers (`buildSigningPageCspHeader`) and origin allowlists.
- **mTLS for Peer Sync**: Enable `MtlsConfig` (`caCert`, `cert`, `key`, `requestCert: true`, `rejectUnauthorized: true`) on `HttpPeerTransport` so every validator authenticates peers via campus PKI certificates.
- **Separate Departmental Validator Keys**: Operate each of the 4 validator nodes under distinct departmental/infrastructure keys (e.g., Registrar, IT Operations, Academic Affairs, Audit) stored in non-exportable keystores/HSMs.
- **Daily Encrypted Backups & Restore Drills**: Run `exportEncryptedBackup` daily to off-host storage and test `restoreEncryptedBackup` periodically to verify chain integrity and checkpoint alignment.
- **External Checkpoint Publishing**: Append signed checkpoints (`CheckpointService`) to an append-only JSONL log and publish daily block hashes to an external campus notice page, repository log, or signed email digest.

## Security Notes

- **Non-Exportable Private Keys**: Production validator, issuer, and approver private keys must be generated and stored in hardware-backed keystores/HSMs or WebCrypto non-extractable keys so private keys cannot be exported.
- **Script-Injection Protection on Signing Pages**: Any browser-based signing or approval UI must enforce strict Content Security Policy (CSP), Subresource Integrity, and XSS defenses to protect signing pages against script injection.
- **mTLS for Peer Sync**: Node-to-node block replication and peer sync in multi-node deployments must use mutual TLS (mTLS) with pinned institutional certificates.
