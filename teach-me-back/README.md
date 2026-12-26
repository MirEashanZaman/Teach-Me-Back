# Teach Me Back Web

Next.js + React + Tailwind CSS frontend for **Teach Me Back** — a learning workspace where explaining a concept in your own words reveals what you understand and what to explore next.

## Features

- **Curated Supported Topics (16)**: A grouped dropdown locks selection to 16 supported topics synced with a read-only topic field, preventing typos or unsupported topics:
  - *Algorithms & Data Structures*: `Binary Search`, `Recursion`, `Hash Tables`, `Big-O Notation`, `Breadth-First Search (BFS)`, `Depth-First Search (DFS)`, `Sorting Algorithms`, `Stack vs Queue`
  - *Web & Backend*: `HTTP GET vs POST`, `REST API Principles`, `CORS`, `JWT vs Session Auth`
  - *Databases & Systems*: `SQL Joins`, `Database Indexing`, `ACID Transactions`, `Caching Basics`
- **Step 1 — Explanation Evaluation**: Submit your explanation to the Rust API (`POST /api/evaluate`) to receive an understanding score (`0–100`), misconception status, feedback, missing concepts, and a follow-up question.
- **Step 2 — Follow-Up Q&A Loop**: Answer the follow-up question (`POST /api/follow-up`) to receive an updated score, resolution status, targeted feedback, and a next question.
- **Polished UX**: Clean light-learning palette, responsive two-column layout, animated loading skeletons, smooth score transitions, and graceful API-offline error handling.

## Running Locally

### Prerequisites

- [Node.js](https://nodejs.org/) (v18+ recommended) and `npm`
- The Rust backend running at `http://127.0.0.1:4000` (see `../teach-me-back-api/README.md`)

### 1. Start the Rust API

In one terminal:

```bash
cd teach-me-back-api
cargo run
```

### 2. Start the Next.js Frontend

In a second terminal:

```bash
cd teach-me-back
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

> Tip (Windows): You can also launch both servers and open the browser automatically by running `run.bat` from the repository root.

## Architecture, Security & Reliability

- **Centralized API Client**: All backend requests and typed contracts live in `src/lib/api.ts` (`evaluateExplanation`, `submitFollowUp`, and `ApiRequestError`), keeping UI components decoupled from raw `fetch` calls.
- **Snapshot Rollback**: Before a new evaluation or follow-up overwrites the current view, the previous snapshot (topic, explanation, evaluation, and follow-up state) is preserved so users can click **Restore previous** at any time.
- **Offline Fallback**: If the Rust API at `http://127.0.0.1:4000` is unreachable, the UI surfaces an API-offline warning banner alongside a clearly labeled **Offline fallback** local estimate so the learning flow never dead-ends.
- **Validation Alignment**: Server-side `400 Bad Request` validation messages from the Rust API are displayed directly without masking them behind an offline fallback.

## Production Build

```bash
cd teach-me-back
npm run build
```
