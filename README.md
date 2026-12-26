# Teach Me Back

An active-recall computer science learning workspace paired with an independent, audit-grade permissioned certificate blockchain node.

**Live Demo:** [https://teach-me-back.vercel.app/](https://teach-me-back.vercel.app/)

## Repository Structure

- [`teach-me-back/`](./teach-me-back/) — Next.js, React, and Tailwind CSS frontend deployed standalone on Vercel. Features 16 curated CS topics, instant `0–100` concept scoring, misconception detection, uncovered concept feedback, targeted follow-up questions, and snapshot rollback. See [`teach-me-back/README.md`](./teach-me-back/README.md).
- [`blockchain-cert-node/`](./blockchain-cert-node/) — Independent self-hosted permissioned certification node with Ed25519 signing, dual-approval governance, 4-validator IBFT consensus, SQLite/PostgreSQL storage, and Phase 6 pre-audit hardening (fail-closed RFC 8785 release sealing, out-of-band pinned public key verification, real PostgreSQL backend termination / ambiguous-commit fault tests, and pinned CI). See [`blockchain-cert-node/README.md`](./blockchain-cert-node/README.md).
- [`teach-me-back-api/`](./teach-me-back-api/) — Optional Rust + Axum backend evaluation API service. See [`teach-me-back-api/README.md`](./teach-me-back-api/README.md).

## Quick Start (Frontend)

```bash
cd teach-me-back
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser. For standalone deployment details and optional `NEXT_PUBLIC_API_URL` backend integration, see [`teach-me-back/README.md`](./teach-me-back/README.md).

## License

Licensed under the MIT License — see [`LICENSE`](./LICENSE) for details.
