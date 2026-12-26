# External Security Audit Scope & Controlled Demonstration Review Package

**Target Package:** `blockchain-cert-node/`  
**Current Classification:** `Controlled demonstration ready`  
**Real Student Credentials:** `NOT AUTHORIZED` (pending PostgreSQL 16 validation, external security audit, and institutional sign-off)

---

## 1. System Scope (Phases 1–6)

| Phase | Scope & Key Modules | Primary Security Properties |
|---|---|---|
| **Phase 1 — Ledger & Canonical Hashing** | `src/types.ts`, `src/canonical.ts`, `src/crypto.ts`, `src/registry.ts`, `src/repository.ts`, `src/chain.ts` | Deterministic UTF-8 JSON canonicalization (sorted keys, no whitespace), explicit `CertificateHashInput` projection, `>=16`-byte lowercase-normalized random salts, SHA-256 digests, Ed25519 signatures, genesis-anchored permission registry, and `VALID / TAMPERED / REVOKED / INVALID` off-chain verification. |
| **Phase 2 — Web Crypto, Governance & Replay Protection** | `src/webcrypto-client.ts`, `src/governance.ts`, `src/nonce-store.ts`, `src/consensus-types.ts` | Non-extractable browser ECDSA P-256 keys (`extractable: false`), strict signing-page CSP (`default-src 'none'`, validated `scriptNonce` & `https://` `connectSrc`, angle-bracket rejection), dual-approval (`>=2` distinct active approvers) key registration/revocation/recovery with height-aware history, and signed monotonic per-signer nonces + `tx_id` deduplication. |
| **Phase 3 — 4-Validator IBFT Consensus & mTLS Transport** | `src/consensus-engine.ts`, `src/peer-transport.ts`, `src/node.ts` | Round-robin proposer `(height + round) % 4`, `3/4` quorum (`2f + 1`), two-stage voting (`PROPOSE -> PREVOTE -> PRECOMMIT -> Commit`), vote-lock unlock proof (`valid_round_proof`), `f + 1` higher-round catch-up, equivocation rejection, and `HttpPeerTransport` with mTLS (`requestCert: true`, `rejectUnauthorized: true`, CN / SHA-256 fingerprint binding, `1 MiB` body cap, `10s` timeout). |
| **Phase 4 — PostgreSQL Adapter, Checkpoints & Encrypted Backups** | `src/postgres-repository.ts`, `src/checkpoint.ts`, `src/backup.ts` | Transactional `BEGIN / COMMIT / ROLLBACK` block + transaction persistence, `BEGIN READ ONLY` chain reads, signed append-only JSONL checkpoints (`verifyCheckpointAgainstChain`), and AES-256-GCM encrypted backups (`scrypt` `N=32768`, `>=12`-char passphrase, AAD over envelope metadata, explicit 16B salt / 12B IV / 16B tag checks, genesis governance replay on restore, `0o600` atomic writes). |
| **Phase 5 — Crash-Safe Commit-Before-Broadcast & Durable Vote State** | `src/consensus-repository.ts`, `src/consensus-engine.ts`, `src/node.ts` | Atomic commit of signed vote + `VoteLockState` + `LockEvidence` (`locked_proposal` + `prevote_proof`) before network broadcast, `PRIMARY KEY (validator_id, height, round, stage)` uniqueness, three-state delivery tracking (`COMMITTED_LOCAL -> TRANSMITTED -> PEER_ACKED`), startup `recoverConsensusState()` gating participation, and exact re-transmission without re-signing. |
| **Phase 6 — 4-Process Validation & RFC 8785 Evidence Manifest** | `phase6/pki.ts`, `phase6/pg-driver.ts`, `phase6/pg-preflight.ts`, `phase6/recovery-verifier.ts`, `phase6/validator-worker.ts`, `phase6/verify-phase6.ts`, `phase6/evidence-manifest.ts`, `phase6/docker-compose.yml` | 4 independent OS Node.js processes communicating over real X.509 mTLS HTTPS, strict PG preflight (fails loudly without silent SQLite fallback), `SIGKILL` + restart byte-identical retransmission checks, independent lock-evidence re-verification from genesis/height-anchored governance, concurrent recovery worker tests, and RFC 8785 (JCS) + Ed25519 `evidence-manifest.json` (`manifest_version: "1.0.0"`). |

---

## 2. Verification Status Boundary

### Locally Verified (Reproducible via npm Scripts)
- **Phases 1–5 Baseline:** `npm run verify:phase1` through `npm run verify:phase5` pass with exit code `0`, strict TypeScript checks (`tsc --noEmit`) pass with zero errors, and `src/*.ts` contains zero inline comments.
- **Phase 6 (4-Process mTLS on SQLite WAL):** `npm run verify:phase6` passes across 4 independent OS processes over real mTLS HTTPS (`sqlite-pg-compat` WAL mode), exercising `SIGKILL` recovery, byte-identical retransmission, independent lock-evidence gating, network partition + catch-up sync, delayed peer acks, SQL primary-key duplicate-vote rejection, DB write-failure rollback, and concurrent recovery workers.
- **Evidence Manifest Sealing:** `npm run seal:phase6` and `npm run verify:manifest6` generate and verify RFC 8785 (JCS) + Ed25519 manifests over frozen artifact directories.
- **Strict PG Fail-Loud Gate:** `PHASE6_REQUIRE_PG=1 npm run verify:phase6` fails loudly when 4 live PostgreSQL instances or the `pg` driver are absent (no silent fallback).

### Pending Before Production / Real Student Credentials
1. **Live PostgreSQL 16 Execution:** Running `npm run preflight:pg6`, `npm run verify:phase6`, `npm run seal:phase6`, and `npm run verify:manifest6` against 4 isolated PostgreSQL 16 instances (`phase6/docker-compose.yml` or dedicated campus DB hosts) into a separate `phase6/artifacts/postgres-run/` directory.
2. **Independent External Security Audit:** Third-party cryptographic, protocol, transport, and operational review covering the threat targets below.
3. **Institutional Sign-Off & Key Ceremony:** Hardware-backed / non-exportable key provisioning across 4 separate departmental validators, campus PKI issuance for mTLS, and formal approval before issuing any real student credentials.

---

## 3. Threat-Model Targets & Audit Questions for External Reviewers

1. **Equivocation After Crash (`src/consensus-engine.ts`, `src/consensus-repository.ts`)**
   - Can any crash window between signing, SQL `COMMIT`, transport dispatch, and `markVoteTransmitted` allow a restarted validator to sign a conflicting vote for the same `(height, round, stage)`?
   - Does the `PRIMARY KEY (validator_id, height, round, stage)` constraint hold under concurrent PostgreSQL 16 sessions and crash recovery?
2. **Forged Lock Evidence (`src/consensus-engine.ts`, `phase6/recovery-verifier.ts`)**
   - Can a Byzantine proposer craft a `ProposalMessage` with a spoofed `valid_round` or malformed `valid_round_proof` to unlock honest validators, or inject corrupted `LockEvidence` into persisted state to bypass `verifyLockEvidenceIndependently`?
3. **Replay & Nonce Bypass (`src/types.ts`, `src/nonce-store.ts`, `src/chain.ts`, `src/node.ts`)**
   - Can a replayed `tx_id` or out-of-order `nonce` pass validation on a non-proposing validator, during `syncFromPeers()`, or after an encrypted backup restore?
   - Are `skipTimestampCheck` paths during catch-up sync safe against stale-transaction injection into live proposals?
4. **Governance Key Compromise & Retroactive Validation (`src/governance.ts`, `src/registry.ts`, `src/chain.ts`)**
   - Can a single compromised approver, a revoked approver, or a replayed `request_id` register, revoke, or recover keys?
   - Does height-aware key/revocation resolution (`getRegistryAtHeight`, `isKeyRevokedAtHeight`) preserve historical chain validity while immediately blocking newly revoked keys at subsequent heights?
5. **mTLS Identity Spoofing & Transport DoS (`src/peer-transport.ts`, `phase6/pki.ts`)**
   - Does `HttpPeerTransport` strictly prevent downgrade to plaintext HTTP, reject untrusted/expired/self-signed client certs, bind TLS client cert identity (`CN` / `fingerprint256`) to `X-Validator-Id`, and bound body size (`1 MiB`) and request timeouts against slowloris or memory exhaustion?
6. **Backup Metadata Tampering & Passphrase Weakening (`src/backup.ts`)**
   - Does AES-256-GCM + `scrypt` (`N=32768, r=8, p=1`) with AAD over envelope metadata (`version`, `algorithm`, `kdf`, `salt_hex`, `iv_hex`) and explicit 16B salt / 12B IV / 16B auth-tag checks reject all metadata, tag-truncation, and ciphertext tampering?
   - Does `restoreEncryptedBackup` safely re-anchor governance from `genesis.genesis_registry` and verify checkpoint alignment?
7. **Concurrent DB Recovery Races (`phase6/validator-worker.ts`, `src/postgres-repository.ts`, `src/consensus-repository.ts`)**
   - Under PostgreSQL 16 `READ COMMITTED` / `REPEATABLE READ`, can two concurrent recovery workers on the same validator DB cause duplicate retransmissions, lost peer-ack updates in `recordPeerAck`, or partial state visibility?
8. **Evidence Manifest Integrity Boundaries (`phase6/evidence-manifest.ts`)**
   - Does `jcsCanonicalize` strictly conform to RFC 8785 (key sorting, number serialization, string escaping, signature omission)?
   - Are operational reviewers clearly informed that a valid Ed25519 manifest signature proves artifact integrity and signer authenticity only, not test correctness or PostgreSQL 16 readiness?

---

## 4. Reviewer Artifact Verification Commands

```bash
cd blockchain-cert-node
npm run verify:phase1
npm run verify:phase2
npm run verify:phase3
npm run verify:phase4
npm run verify:phase5
npm run verify:phase6
npm run seal:phase6
npm run verify:manifest6
```
