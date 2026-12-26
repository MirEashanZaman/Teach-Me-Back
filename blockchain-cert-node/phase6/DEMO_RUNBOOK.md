# Live Demo Runbook — Permissioned Certificate Blockchain

**Working Directory:** `cd blockchain-cert-node`  
**Classification:** Controlled demonstration ready (`real_student_credentials: "not authorized"`)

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

### E. Evidence Manifest Sealing & Verification (RFC 8785 + Ed25519)
```bash
npm run seal:phase6
npm run verify:manifest6
```
- **Expected:** `seal:phase6` freezes the 4 artifacts, canonicalizes the unsigned manifest via RFC 8785 (JCS), and signs with an offline Ed25519 key; `verify:manifest6` recomputes all 4 artifact byte sizes/SHA-256 digests and verifies the Ed25519 signature (`valid: true`, `verified_artifacts: 4`).

---

## 2. 7-Step Phase 5/6 Crash-Recovery Talking Script

1. **Commit:** Validator atomically persists the signed vote, `VoteLockState`, and `LockEvidence` to disk/DB as `COMMITTED_LOCAL` before touching the network.
2. **Broadcast (Blocked):** Crash injection fires at `AFTER_COMMIT_BEFORE_BROADCAST`, halting before the vote leaves the process.
3. **`SIGKILL`:** The OS terminates the validator process immediately (no graceful shutdown hooks).
4. **Restart:** A fresh OS Node.js process boots against the same durable database and blocks consensus participation until startup recovery completes.
5. **Recover & Verify Lock Evidence:** Startup recovery reloads durable state and independently verifies `locked_proposal` + `prevote_proof` (`>= 3/4` distinct valid signatures) against genesis/height-anchored governance before restoring `VoteLockState`.
6. **Byte-Identical Retransmission (`0` Signing Calls):** The `COMMITTED_LOCAL` vote envelope is retransmitted byte-for-byte (identical canonical payload and signature bytes, zero new signing invocations) and marked `TRANSMITTED` (then `PEER_ACKED` on peer acknowledgment).
7. **Reject Conflicting Vote:** Any subsequent attempt to sign or insert a conflicting vote for the same `(validator_id, height, round, stage)` is blocked by both the reconstructed `ConsensusRoundGuard` and the SQL `PRIMARY KEY`.

---

## 3. Honest Scope & Faculty Q&A

| Verified Locally | Still Pending Before Production |
|---|---|
| Phases 1–5 baseline + Phase 6 4-process mTLS suite on per-validator `node:sqlite` WAL, strict PG fail-loud preflight, and RFC 8785 manifest sealing/verification. | Live **PostgreSQL 16** execution across 4 isolated instances (`postgres-run/`), **independent external security audit**, and **institutional sign-off** before any real student credentials. |

- **Why no Ethereum / MetaMask?** University credentials require institutional accountability, zero gas fees, predictable finality, and no public PII exposure; a 4-validator permissioned IBFT ledger with campus PKI/mTLS and browser Web Crypto (`extractable: false`) fits departmental governance without public-chain risks.
- **What does a valid manifest signature prove — and not prove?** It proves the 4 frozen artifact files have not been altered since sealing and were signed by the holder of the offline release key; it does **not** prove test correctness, PostgreSQL 16 readiness, or production security.
- **Why are real student credentials excluded right now?** Production issuance is gated on live PostgreSQL 16 validation, an independent external security audit, and hardware-backed departmental key provisioning; all current runs use synthetic test data only.
