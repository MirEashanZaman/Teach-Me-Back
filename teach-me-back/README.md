# Teach Me Back Web

Next.js + React + Tailwind CSS frontend for **Teach Me Back** — a learning workspace where explaining a concept in your own words reveals what you understand and what to explore next.

**Live Demo:** [https://teach-me-back.vercel.app/](https://teach-me-back.vercel.app/)

## Features

- **Curated Supported Topics (16)**: A grouped dropdown locks selection to 16 supported CS topics synced with a read-only topic field, preventing typos or unsupported topics:
  - *Algorithms & Data Structures*: `Binary Search`, `Recursion`, `Hash Tables`, `Big-O Notation`, `Breadth-First Search (BFS)`, `Depth-First Search (DFS)`, `Sorting Algorithms`, `Stack vs Queue`
  - *Web & Backend*: `HTTP GET vs POST`, `REST API Principles`, `CORS`, `JWT vs Session Auth`
  - *Databases & Systems*: `SQL Joins`, `Database Indexing`, `ACID Transactions`, `Caching Basics`
- **Step 1 — Explanation Evaluation**: Submit an explanation to receive an understanding score (`0–100`) with threshold-based status badges (`Needs depth` `< 50`, `On track` `50–79`, `Strong` `>= 80`), misconception detection, feedback, missing concepts, and a targeted follow-up question.
- **Step 2 — Follow-Up Q&A Loop**: Answer the follow-up question to receive an updated score, resolution status, targeted feedback, and a next question.
- **Polished UX**: Clean light-learning palette, responsive two-column layout, animated loading skeletons, smooth score transitions, and snapshot rollback (`Restore previous`).

## Running Locally

### Prerequisites

- [Node.js](https://nodejs.org/) (v18+ recommended) and `npm`

```bash
cd teach-me-back
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

### Optional Backend Integration

By default, the app runs standalone with its built-in concept evaluator (ideal for Vercel-only deployment). To connect an external API backend (such as `../teach-me-back-api`):

1. Set the `NEXT_PUBLIC_API_URL` environment variable to your API base URL (e.g., `http://127.0.0.1:4000` locally).
2. Restart or redeploy the app—requests will route to `POST /api/evaluate` and `POST /api/follow-up`.

## Architecture, Security & Reliability

* **Centralized API Client**: All evaluation requests and typed contracts live in `src/lib/api.ts` (`evaluateExplanation`, `submitFollowUp`, and `ApiRequestError`), keeping UI components decoupled from raw `fetch` calls.
* **Snapshot Rollback**: Before a new evaluation or follow-up overwrites the current view, the previous snapshot (topic, explanation, evaluation, and follow-up state) is preserved so users can click **Restore previous** at any time.
* **Graceful Standalone Mode**: When `NEXT_PUBLIC_API_URL` is unset, `src/lib/api.ts` resolves directly with the built-in concept evaluator without firing unconfigured network requests, keeping the browser console clean.
* **Validation Alignment**: When connected to a backend API, server-side `400 Bad Request` validation messages are displayed directly.

## Production Build

```bash
cd teach-me-back
npm run build
```
