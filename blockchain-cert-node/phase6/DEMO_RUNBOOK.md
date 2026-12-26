# Live Demo Runbook — Permissioned Certificate Blockchain

**Working Directory:** `cd blockchain-cert-node`  
**Classification:** Controlled demonstration ready  
**Live PostgreSQL 16 Validation:** Verified in CI (GitHub Actions `phase6-pg16.yml`, run #1 passed on `ubuntu-latest`; `postgresql_16_validation: "passed"`, `signed_payload_sha256: d5ff2054a8f967e8b71d458bf5c4b4b781a0deeead7b132235a4b63233221993`)  
**Remaining Gates:** `external_security_audit: "pending"`, `real_student_credentials: "not authorized"`

---

## 1. Live Walkthrough Commands (Run in Order)

### A. Typecheck Baseline
```bash
npx tsc --noEmit
npx tsc -p phase6/tsconfig.json --noEmit
```
- **Expected:** Both exit `0` with zero TypeScript errors across Phases 1–5 and Phase 6.

### B. Phases 1–5 Baseline Verification
```bash
npm run verify:phase1
npm run verify:phase2
npm run verify:phase3
npm run verify:phase4
npm run verify:phase5
```
- `verify:phase1`: Issues a salted (`>=16B`) certificate, reloads after simulated restart, confirms `VALID` on intact copy and `TAMPERED` on mutated field/salt.
- `verify:phase2`: Proves non-extractable ECDSA P-256 signing, strict CSP/origin/XSS guards, dual-approval (`>=2`) key governance, immediate revocation, and monotonic nonce replay rejection.
- `verify:phase3`: Runs 4-validator IBFT consensus (`4/4` commit, `3/4` with 1 offline, safe pause with 2 offline, `RoundChange` recovery, equivocation rejection, and catch-up sync).
- `verify:phase4`: Executes 4-validator issuance, signed JSONL checkpoint export, AES-256-GCM backup/wipe/restore, revocation + replacement (`REVOKED` vs `VALID`), and PostgreSQL `BEGIN/COMMIT/ROLLBACK`.
- `verify:phase5`: Injects crashes at `BEFORE_PERSIST`, `DURING_PERSIST`, `AFTER_COMMIT_BEFORE_BROADCAST`, and `AFTER_BROADCAST`, proving atomic commit-before-broadcast and unique `(validator_id, height, round, stage)` constraints.

### C. Phase 6 Distributed mTLS Validation (4 Independent OS Processes + `node:sqlite` WAL Fallback)
```bash
npm run verify:phase6
```
- **Expected:** Spawns **4 independent Node.js processes** communicating over **real X.509 mTLS HTTPS** (`requestCert: true`, `rejectUnauthorized: true`, CN + SHA-256 fingerprint binding) using per-validator `node:sqlite` WAL databases executing the PostgreSQL DDL. Writes frozen artifacts to `phase6/artifacts/run-<timestamp>/` and exits `0`.

### D. Fail-Loud PostgreSQL 16 Preflight Check
```powershell
$env:PHASE6_REQUIRE_PG = "1"; npm run verify:phase6; Remove-Item Env:PHASE6_REQUIRE_PG
```
- **Expected:** Deliberately exits with **code `1`** (`PostgreSQL mode requires exactly 4 comma-separated connection strings in PHASE6_PG_URLS... Refusing to fall back to node:sqlite.`), proving strict PG mode never silently downgrades.

### E. Evidence Manifest Verification (RFC 8785 + Ed25519)
```powershell
$env:PHASE6_ARTIFACT_DIR = "phase6/artifacts/postgres-run"
$env:PHASE6_RELEASE_PUBLIC_KEY_PATH = "<path-to-out-of-band-release-key-public.pem>"
$env:PHASE6_RELEASE_PUBLIC_KEY_SHA256 = "bd2909c2f2371773e3e165b19f447b941d5d0fc904f27a47d09bbc4e990db78e"
npm run verify:manifest6
```
- **Expected:** Fails closed if `PHASE6_RELEASE_PUBLIC_KEY_PATH` or `PHASE6_RELEASE_PUBLIC_KEY_SHA256` is missing, if the key fingerprint does not match the pinned SHA-256, or if a bundle-local key is passed without explicit pinning (`PHASE6_ALLOW_BUNDLE_KEY_WITH_PIN=1` for legacy bundles). On a valid out-of-band key + pinned fingerprint, recomputes all 4 artifact byte sizes and SHA-256 digests and verifies the Ed25519 signature (`valid: true`, `verified_artifacts: 4`, `signed_payload_sha256: d5ff2054a8f967e8b71d458bf5c4b4b781a0deeead7b132235a4b63233221993`).

### F. Database Failure Boundary (Injected vs. Real PostgreSQL Faults)
- **Injected application-layer failure (`verify:phase6`):** `setFailNextWrite()` simulates a write failure before SQL driver dispatch to verify transaction rollback plumbing without requiring a live PostgreSQL process kill.
- **Real PostgreSQL backend & TCP faults (`npm run verify:pg-faults`):** Against a live PostgreSQL instance (`PHASE6_FAULT_PG_URL` or `PHASE6_PG_URLS`), exercises real `pg_terminate_backend(pg_backend_pid())` mid-transaction, TCP socket drop before `COMMIT` reaches PostgreSQL, TCP socket drop after server `COMMIT` before client ack (ambiguous commit outcome), and post-restart `recoverConsensusState()` byte-identical retransmission with conflicting-vote rejection.

---

## 2. Artifact Directories, Provenance & Offline Key Expectations

- **Separate Artifact Directories (Never Merged or Overwritten):**
  - `phase6/artifacts/run-<timestamp>/` — Local 4-process mTLS run on `node:sqlite` WAL fallback.
  - `phase6/artifacts/postgres18-dryrun/` — Local 4-cluster PostgreSQL 18.4 dry-run (`postgresql_16_validation: "pending"`).
  - `phase6/artifacts/postgres-run/` — Live PostgreSQL 16 CI run (`postgresql_16_validation: "passed"`).
- **Artifact Provenance & CI Lineage:** `phase6/artifacts/postgres-run/evidence-manifest.json` seals the 4 frozen artifacts produced in GitHub Actions `.github/workflows/phase6-pg16.yml` (run #1 on `ubuntu-latest`, `source_revision: 86b7a3ec194063b9b4b520eba282256c878c5542`), downloaded from the CI run and sealed offline on Windows (`win32 10.0.26100`).
- **Offline Ed25519 Key Storage & Verification:** The release private key must remain strictly offline (never committed to Git or stored in CI secrets). Distribute only the corresponding public key (`PHASE6_RELEASE_PUBLIC_KEY_PATH`) out-of-band so independent reviewers can verify `evidence-manifest.json` against the 4 frozen artifact files.

---

## 3. 7-Step Phase 5/6 Crash-Recovery Talking Script

1. **Commit:** Validator atomically persists the signed vote, `VoteLockState`, and `LockEvidence` to disk/DB as `COMMITTED_LOCAL` before touching the network.
2. **Broadcast (Blocked):** Crash injection fires at `AFTER_COMMIT_BEFORE_BROADCAST`, halting before the vote leaves the process.
3. **`SIGKILL`:** The OS terminates the validator process immediately (no graceful shutdown hooks).
4. **Restart:** A fresh OS Node.js process boots against the same durable database and blocks consensus participation until startup recovery completes.
5. **Recover & Verify Lock Evidence:** Startup recovery reloads durable state and independently verifies `locked_proposal` + `prevote_proof` (`>= 3/4` distinct valid signatures) against genesis/height-anchored governance before restoring `VoteLockState`.
6. **Byte-Identical Retransmission (`0` Signing Calls):** The `COMMITTED_LOCAL` vote envelope is retransmitted byte-for-byte (identical canonical payload and signature bytes, zero new signing invocations) and marked `TRANSMITTED` (then `PEER_ACKED` on peer acknowledgment).
7. **Reject Conflicting Vote:** Any subsequent attempt to sign or insert a conflicting vote for the same `(validator_id, height, round, stage)` is blocked by both the reconstructed `ConsensusRoundGuard` and the SQL `PRIMARY KEY`.

---

## 4. Honest Scope & Faculty Q&A

| Verified (Local & CI) | Still Pending Before Production |
|---|---|
| Phases 1–5 baseline (local), Phase 6 4-process mTLS on `node:sqlite` WAL and PostgreSQL 18.4 (local), **live PostgreSQL 16 validation (Verified in CI, run #1)**, and offline RFC 8785 + Ed25519 manifest verification (`postgresql_16_validation: "passed"`). | **Independent external security audit** (`external_security_audit: "pending"`) and **institutional sign-off** (`real_student_credentials: "not authorized"`) before any real student credentials. |

- **Why no Ethereum / MetaMask?** University credentials require institutional accountability, zero gas fees, predictable finality, and no public PII exposure; a 4-validator permissioned IBFT ledger with campus PKI/mTLS and browser Web Crypto (`extractable: false`) fits departmental governance without public-chain risks.
- **What does a valid manifest signature prove — and not prove?** It proves the 4 frozen artifact files have not been altered since sealing and were signed by the holder of the offline release key; it does **not** prove test correctness or authorize production deployment on its own.
- **Why are real student credentials excluded right now?** Even with PostgreSQL 16 CI validation passed, production issuance remains gated on an independent external security audit and hardware-backed departmental key provisioning; all current runs use synthetic test data only.
