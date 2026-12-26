# Teach Me Back API

Rust + Axum backend service for **Teach Me Back**. It evaluates learner explanations using case-insensitive concept matching, stop-word filtering, technical term weighting, and follow-up Q&A scoring.

## Tech Stack

- **Rust** + **Tokio**
- **Axum** HTTP server
- **Serde** JSON serialization/deserialization
- **tower-http** CORS middleware (configured for `http://localhost:3000` and `http://127.0.0.1:3000`)

## Architecture, Security & Reliability

- **Strategy & Service Layer**: Route handlers (`/api/evaluate`, `/api/follow-up`) stay thin and delegate scoring to an injected `EvaluatorService` backed by the `EvaluationStrategy` trait (`HeuristicEvaluationStrategy`), making it straightforward to swap or extend scoring implementations.
- **CORS Allowlist**: Restricted to `http://localhost:3000` and `http://127.0.0.1:3000` with only `GET`, `POST`, and `Content-Type` permitted.
- **Input Validation & Topic Allowlist**: All required fields are validated server-side before scoring (`topic <= 120` chars; `explanation`, `student_question`, and `answer <= 4000` chars). Topics are restricted (case-insensitive trim) to 16 curated topics across three groups:
  - *Algorithms & Data Structures*: `Binary Search`, `Recursion`, `Hash Tables`, `Big-O Notation`, `Breadth-First Search (BFS)`, `Depth-First Search (DFS)`, `Sorting Algorithms`, `Stack vs Queue`
  - *Web & Backend*: `HTTP GET vs POST`, `REST API Principles`, `CORS`, `JWT vs Session Auth`
  - *Databases & Systems*: `SQL Joins`, `Database Indexing`, `ACID Transactions`, `Caching Basics`
  Invalid, empty, or unsupported inputs return `400 Bad Request` with a clear JSON `{ "error": "..." }` payload.

## Running Locally

### Prerequisites

- [Rust toolchain](https://www.rust-lang.org/tools/install) (`cargo`, `rustc`)

### Start the Server

```bash
cd teach-me-back-api
cargo run
```

The API listens on `http://127.0.0.1:4000`.

## Endpoints

### `GET /health`

Checks that the API is running.

**Response (`200 OK`, `text/plain`):**

```text
ok
```

### `POST /api/evaluate`

Evaluates a learner's explanation for a given topic and returns an understanding score, missing concepts, misconception flag, feedback, and a follow-up question.

**Request (`application/json`):**

```json
{
  "topic": "Binary Search",
  "explanation": "Binary search finds a target value in a sorted array by comparing it to the middle element and repeatedly halving the search space until the target is found, running in O(log n) time."
}
```

**Response (`200 OK`, `application/json`):**

```json
{
  "score": 77,
  "missing_concepts": [],
  "misconception_flag": false,
  "feedback": "Good start. You addressed the key terms in Binary Search.",
  "follow_up_question": "Can you give a specific example of Binary Search and explain why it works that way?"
}
```

### `POST /api/follow-up`

Evaluates a learner's answer to a follow-up question and returns an updated score, resolution status, feedback, and a next question.

**Request (`application/json`):**

```json
{
  "topic": "Binary Search",
  "explanation": "Binary search finds a target value in a sorted array by comparing it to the middle element and repeatedly halving the search space until the target is found, running in O(log n) time.",
  "student_question": "Can you give a specific example of Binary Search and explain why it works that way?",
  "answer": "In a sorted array from 1 to 100, searching for 73 checks 50 first, eliminates the lower half, then checks 75 and narrows the bounds until finding 73 in just a few comparisons."
}
```

**Response (`200 OK`, `application/json`):**

```json
{
  "updated_score": 100,
  "resolved": true,
  "feedback": "Your response meaningfully addresses your question about Binary Search. You added useful detail; strengthen it further with a concrete example or a link to the bigger idea.",
  "next_question": "How would you use your explanation of Binary Search to predict what happens in a new example?"
}
```
