"use client";

import { useState, type FormEvent } from "react";
import {
  ApiRequestError,
  buildOfflineEvaluationFallback,
  buildOfflineFollowUpFallback,
  evaluateExplanation,
  submitFollowUp,
  type EvaluationRequest,
  type EvaluationResponse,
  type FollowUpRequest,
  type FollowUpResponse,
} from "../lib/api";

const topicGroups = [
  {
    label: "Algorithms & Data Structures",
    topics: [
      "Binary Search",
      "Recursion",
      "Hash Tables",
      "Big-O Notation",
      "Breadth-First Search (BFS)",
      "Depth-First Search (DFS)",
      "Sorting Algorithms",
      "Stack vs Queue",
    ],
  },
  {
    label: "Web & Backend",
    topics: [
      "HTTP GET vs POST",
      "REST API Principles",
      "CORS",
      "JWT vs Session Auth",
    ],
  },
  {
    label: "Databases & Systems",
    topics: [
      "SQL Joins",
      "Database Indexing",
      "ACID Transactions",
      "Caching Basics",
    ],
  },
] as const;

interface LearningSnapshot {
  topic: string;
  explanation: string;
  evaluation: EvaluationResponse;
  followUpResult: FollowUpResponse | null;
  isOfflineFallback: boolean;
}

export default function Home() {
  const [topic, setTopic] = useState("");
  const [explanation, setExplanation] = useState("");
  const [evaluation, setEvaluation] = useState<EvaluationResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offlineWarning, setOfflineWarning] = useState<string | null>(null);
  const [isOfflineFallback, setIsOfflineFallback] = useState(false);
  const [followUpAnswer, setFollowUpAnswer] = useState("");
  const [followUpResult, setFollowUpResult] = useState<FollowUpResponse | null>(null);
  const [isFollowUpLoading, setIsFollowUpLoading] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [previousSnapshot, setPreviousSnapshot] = useState<LearningSnapshot | null>(null);

  function captureSnapshot() {
    if (!evaluation) {
      return;
    }
    setPreviousSnapshot({
      topic,
      explanation,
      evaluation,
      followUpResult,
      isOfflineFallback,
    });
  }

  function handleSelectTopic(selectedTopic: string) {
    setTopic(selectedTopic);
    setEvaluation(null);
    setError(null);
    setOfflineWarning(null);
    setIsOfflineFallback(false);
    setFollowUpAnswer("");
    setFollowUpResult(null);
    setFollowUpError(null);
  }

  function handleRestorePrevious() {
    if (!previousSnapshot) {
      return;
    }
    setTopic(previousSnapshot.topic);
    setExplanation(previousSnapshot.explanation);
    setEvaluation(previousSnapshot.evaluation);
    setFollowUpResult(previousSnapshot.followUpResult);
    setIsOfflineFallback(previousSnapshot.isOfflineFallback);
    setError(null);
    setOfflineWarning(
      previousSnapshot.isOfflineFallback
        ? "Offline mode: concept-based estimate (start Rust API on :4000 for full scoring)"
        : null,
    );
    setFollowUpError(null);
    setFollowUpAnswer("");
    setPreviousSnapshot(null);
  }

  async function handleEvaluate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    captureSnapshot();
    setError(null);
    setOfflineWarning(null);
    setIsOfflineFallback(false);
    setEvaluation(null);
    setFollowUpAnswer("");
    setFollowUpResult(null);
    setFollowUpError(null);
    setIsLoading(true);

    const request: EvaluationRequest = { topic: topic.trim(), explanation: explanation.trim() };

    try {
      const result = await evaluateExplanation(request);
      setEvaluation(result);
    } catch (caughtError) {
      if (caughtError instanceof ApiRequestError && caughtError.isOffline) {
        setOfflineWarning(caughtError.message);
        setIsOfflineFallback(true);
        setEvaluation(buildOfflineEvaluationFallback(request));
      } else {
        setError(
          caughtError instanceof Error
            ? caughtError.message
            : "Could not complete your evaluation. Please try again.",
        );
      }
    } finally {
      setIsLoading(false);
    }
  }

  async function handleFollowUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!evaluation) {
      return;
    }

    captureSnapshot();
    setFollowUpError(null);
    setIsFollowUpLoading(true);

    const activeQuestion = followUpResult?.next_question ?? evaluation.follow_up_question;
    const request: FollowUpRequest = {
      topic: topic.trim(),
      explanation: explanation.trim(),
      student_question: activeQuestion,
      answer: followUpAnswer.trim(),
    };

    try {
      const result = await submitFollowUp(request);
      setFollowUpResult(result);
      setFollowUpAnswer("");
    } catch (caughtError) {
      if (caughtError instanceof ApiRequestError && caughtError.isOffline) {
        const baseScore = followUpResult ? followUpResult.updated_score : evaluation.score;
        setFollowUpError(caughtError.message);
        setIsOfflineFallback(true);
        setFollowUpResult(buildOfflineFollowUpFallback(request, baseScore));
        setFollowUpAnswer("");
      } else {
        setFollowUpError(
          caughtError instanceof Error
            ? caughtError.message
            : "Could not submit your follow-up answer. Please try again.",
        );
      }
    } finally {
      setIsFollowUpLoading(false);
    }
  }

  const activeScore = evaluation
    ? followUpResult
      ? followUpResult.updated_score
      : evaluation.score
    : 0;
  const clampedScore = Math.min(100, Math.max(0, activeScore));
  const scoreDelta =
    evaluation && followUpResult ? followUpResult.updated_score - evaluation.score : 0;
  const statusLabel = evaluation
    ? evaluation.misconception_flag
      ? "Misconception found"
      : activeScore <= 20
        ? "Needs more detail"
        : "On track"
    : "";

  return (
    <main className="min-h-screen bg-[var(--color-bg)] text-[var(--color-fg)]">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-6 sm:px-8 sm:py-8">
        <header className="flex h-14 items-center justify-between border-b border-[var(--color-border)] pb-4">
          <a
            href="#main"
            className="flex w-fit items-center gap-2.5 rounded-md text-[17px] font-semibold tracking-tight text-[var(--color-fg)] transition-colors duration-150 hover:text-[var(--color-accent)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-accent)]"
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="text-[var(--color-accent)]"
            >
              <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
              <path d="M8 7h6" />
              <path d="M8 11h8" />
            </svg>
            <span>Teach Me Back</span>
          </a>
          <span className="font-mono text-xs text-[var(--color-muted)]">
            16 CS topics
          </span>
        </header>

        <section
          id="main"
          className="grid items-start gap-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(360px,0.95fr)]"
        >
          <div className="flex flex-col gap-6">
            <div className="max-w-xl">
              <p className="text-[13px] font-medium text-[var(--color-accent)]">
                Active recall practice
              </p>
              <h1 className="mt-2 text-3xl font-medium leading-[1.12] tracking-[-0.02em] text-[var(--color-fg)] sm:text-[40px]">
                Explain a concept in your own words
              </h1>
              <p className="mt-3 text-base leading-6 text-[var(--color-secondary)]">
                Write how an algorithm, web protocol, or database concept works. You get an understanding score, uncovered concepts, and a targeted follow-up question.
              </p>
            </div>

            <form
              onSubmit={handleEvaluate}
              className="flex flex-col gap-5 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-6 shadow-[0_1px_2px_rgba(31,27,22,0.05)]"
            >
              <div className="flex items-center justify-between gap-4 border-b border-[var(--color-border)] pb-4">
                <h2 className="text-base font-medium text-[var(--color-fg)]">
                  Your explanation
                </h2>
                <span className="font-mono text-xs text-[var(--color-muted)]">
                  01 / 02
                </span>
              </div>

              <div className="flex flex-col gap-2">
                <label
                  htmlFor="topic-select"
                  className="text-sm font-medium text-[var(--color-fg)]"
                >
                  Topic
                </label>
                <select
                  id="topic-select"
                  name="topicSelect"
                  value={topic}
                  required
                  onChange={(event) => handleSelectTopic(event.target.value)}
                  className={`h-11 cursor-pointer rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-sm font-normal outline-none transition-colors duration-150 hover:border-[var(--color-border-strong)] focus:border-[var(--color-accent)] focus:ring-2 focus:ring-[var(--color-accent)]/15 ${
                    topic ? "text-[var(--color-fg)]" : "text-[var(--color-muted)]"
                  }`}
                >
                  <option value="" disabled>
                    Select topic
                  </option>
                  {topicGroups.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.topics.map((item) => (
                        <option key={item} value={item} className="text-[var(--color-fg)]">
                          {item}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <span className="text-xs text-[var(--color-muted)]">
                  Select a supported topic to evaluate
                </span>
              </div>

              <div className="flex flex-col gap-2">
                <label
                  htmlFor="explanation"
                  className="text-sm font-medium text-[var(--color-fg)]"
                >
                  Explanation
                </label>
                <textarea
                  id="explanation"
                  name="explanation"
                  value={explanation}
                  onChange={(event) => setExplanation(event.target.value)}
                  required
                  minLength={10}
                  rows={8}
                  className="resize-y rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-3 text-sm font-normal leading-6 text-[var(--color-fg)] outline-none transition-colors duration-150 placeholder:text-[var(--color-muted)] hover:border-[var(--color-border-strong)] focus:border-[var(--color-accent)] focus:ring-2 focus:ring-[var(--color-accent)]/15"
                  placeholder="Describe how it works as if you were teaching a classmate"
                />
                <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-muted)]">
                  <span>Write two or three clear sentences</span>
                  <span className="font-mono tabular-nums">
                    {explanation.trim() ? explanation.trim().split(/\s+/).length : 0} words
                  </span>
                </div>
              </div>

              <button
                type="submit"
                disabled={isLoading || !topic.trim() || explanation.trim().length < 10}
                className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-[10px] bg-[var(--color-accent)] px-5 text-sm font-medium text-[var(--color-on-accent)] transition-[background-color,transform] duration-150 hover:bg-[var(--color-accent-hover)] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isLoading ? (
                  <>
                    <span className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent" />
                    <span>Reviewing explanation</span>
                  </>
                ) : (
                  <>
                    <span>Evaluate explanation</span>
                    <svg
                      aria-hidden="true"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M5 12h14" />
                      <path d="m12 5 7 7-7 7" />
                    </svg>
                  </>
                )}
              </button>
            </form>
          </div>

          <aside
            aria-live="polite"
            className="flex min-h-[420px] flex-col rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-6 shadow-[0_1px_2px_rgba(31,27,22,0.05)]"
          >
            {isLoading ? (
              <div className="flex flex-1 flex-col justify-center gap-6 py-4" aria-busy="true">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex flex-col gap-2">
                    <div className="h-3 w-28 rounded bg-[var(--color-raised)]" />
                    <div className="h-6 w-44 rounded bg-[var(--color-raised)]" />
                  </div>
                  <div className="h-6 w-24 rounded-md bg-[var(--color-raised)]" />
                </div>

                <div className="flex items-center gap-4 rounded-xl bg-[var(--color-raised)]/60 p-4">
                  <div className="h-12 w-16 shrink-0 rounded-lg bg-[var(--color-surface)]" />
                  <div className="flex flex-1 flex-col gap-2">
                    <div className="h-3 w-32 rounded bg-[var(--color-border)]" />
                    <div className="h-2 w-full rounded bg-[var(--color-border)]" />
                  </div>
                </div>

                <p className="text-center text-sm text-[var(--color-secondary)]">
                  Checking concept coverage and clarity
                </p>
              </div>
            ) : error ? (
              <div
                role="alert"
                className="my-auto rounded-xl border border-[var(--color-destructive)]/20 bg-[var(--color-destructive-bg)] p-5"
              >
                <div className="flex items-center gap-2 text-sm font-medium text-[var(--color-destructive)]">
                  <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <path d="M12 8v4" />
                    <path d="M12 16h.01" />
                  </svg>
                  <span>Evaluation unavailable</span>
                </div>
                <p className="mt-2 text-sm leading-6 text-[var(--color-secondary)]">{error}</p>
                {previousSnapshot && (
                  <button
                    type="button"
                    onClick={handleRestorePrevious}
                    className="mt-4 cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-xs font-medium text-[var(--color-fg)] transition-colors duration-150 hover:bg-[var(--color-raised)]"
                  >
                    Restore previous
                  </button>
                )}
              </div>
            ) : evaluation ? (
              <div className="flex flex-col gap-6">
                {offlineWarning && (
                  <div
                    role="alert"
                    className="rounded-lg border border-[var(--color-warning)]/20 bg-[var(--color-warning-bg)] px-4 py-3 text-xs leading-5 text-[var(--color-warning)]"
                  >
                    Offline mode: concept-based estimate (start Rust API on :4000 for full scoring)
                  </div>
                )}

                <div className="flex items-start justify-between gap-4 border-b border-[var(--color-border)] pb-4">
                  <div>
                    <p className="text-xs text-[var(--color-muted)]">Learning snapshot</p>
                    <h2 className="mt-1 inline-block border-b-2 border-[var(--color-accent)] pb-1 text-xl font-medium text-[var(--color-fg)]">
                      {topic.trim()}
                    </h2>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <span
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        evaluation.misconception_flag || activeScore <= 20
                          ? "bg-[var(--color-warning-bg)] text-[var(--color-warning)]"
                          : "bg-[var(--color-positive-bg)] text-[var(--color-positive)]"
                      }`}
                    >
                      {statusLabel}
                    </span>
                    {previousSnapshot && (
                      <button
                        type="button"
                        onClick={handleRestorePrevious}
                        className="cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1 text-xs font-medium text-[var(--color-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] hover:text-[var(--color-fg)]"
                      >
                        Restore previous
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-raised)]/55 p-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-mono text-3xl font-medium leading-none tabular-nums text-[var(--color-fg)]">
                        {clampedScore}
                      </span>
                      <span className="font-mono text-sm tabular-nums text-[var(--color-muted)]">
                        / 100
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {scoreDelta > 0 && (
                        <span className="font-mono text-xs font-medium tabular-nums text-[var(--color-positive)]">
                          +{scoreDelta} vs initial
                        </span>
                      )}
                      {isOfflineFallback && (
                        <span className="font-mono text-xs text-[var(--color-muted)]">
                          Offline estimate
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-sm bg-[var(--color-border)]">
                    <div
                      className="h-full w-full origin-left bg-[var(--color-accent)] transition-transform duration-300 ease-out"
                      style={{ transform: `scaleX(${clampedScore / 100})` }}
                    />
                  </div>
                  <p className="text-xs text-[var(--color-muted)]">
                    Understanding score — a baseline for your next revision
                  </p>
                </div>

                <section className="flex flex-col gap-1.5">
                  <h3 className="text-sm font-medium text-[var(--color-fg)]">Feedback</h3>
                  <p className="text-sm leading-6 text-[var(--color-secondary)]">
                    {evaluation.feedback}
                  </p>
                </section>

                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium text-[var(--color-fg)]">
                    Concepts to explore
                  </h3>
                  {evaluation.missing_concepts.length > 0 ? (
                    <ul className="flex flex-wrap gap-2">
                      {evaluation.missing_concepts.map((concept) => (
                        <li
                          key={concept}
                          className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1 text-xs font-medium text-[var(--color-fg)]"
                        >
                          {concept}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-[var(--color-secondary)]">
                      All core concepts covered
                    </p>
                  )}
                </section>

                <section className="flex flex-col gap-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg)] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-medium text-[var(--color-accent)]">
                      Follow-up question
                    </p>
                    <span className="font-mono text-xs text-[var(--color-muted)]">
                      02 / 02
                    </span>
                  </div>
                  <p className="text-sm font-medium leading-6 text-[var(--color-fg)]">
                    {followUpResult?.next_question ?? evaluation.follow_up_question}
                  </p>

                  <form onSubmit={handleFollowUp} className="flex flex-col gap-3">
                    <label
                      htmlFor="follow-up-answer"
                      className="flex flex-col gap-1.5 text-xs font-medium text-[var(--color-secondary)]"
                    >
                      Your answer
                      <textarea
                        id="follow-up-answer"
                        name="followUpAnswer"
                        value={followUpAnswer}
                        onChange={(event) => setFollowUpAnswer(event.target.value)}
                        required
                        rows={4}
                        className="resize-y rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5 text-sm font-normal leading-6 text-[var(--color-fg)] outline-none transition-colors duration-150 placeholder:text-[var(--color-muted)] hover:border-[var(--color-border-strong)] focus:border-[var(--color-accent)] focus:ring-2 focus:ring-[var(--color-accent)]/15"
                        placeholder="Explain your reasoning in a couple of sentences"
                      />
                    </label>

                    <button
                      type="submit"
                      disabled={isFollowUpLoading || !followUpAnswer.trim()}
                      className="flex h-10 cursor-pointer items-center justify-center gap-2 rounded-[10px] bg-[var(--color-fg)] px-4 text-sm font-medium text-[var(--color-surface)] transition-[background-color,transform] duration-150 hover:bg-[var(--color-accent)] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isFollowUpLoading ? (
                        <>
                          <span className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent" />
                          <span>Checking answer</span>
                        </>
                      ) : (
                        <span>Submit follow-up</span>
                      )}
                    </button>
                  </form>

                  {followUpError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-[var(--color-destructive)]/20 bg-[var(--color-destructive-bg)] p-3 text-xs leading-5 text-[var(--color-destructive)]"
                    >
                      {followUpError}
                    </div>
                  )}

                  {isFollowUpLoading && !followUpResult && (
                    <div
                      className="flex flex-col gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
                      aria-busy="true"
                    >
                      <div className="h-3 w-28 rounded bg-[var(--color-raised)]" />
                      <div className="h-3 w-full rounded bg-[var(--color-raised)]" />
                      <p className="text-xs text-[var(--color-muted)]">
                        Updating score and next question
                      </p>
                    </div>
                  )}

                  {followUpResult && (
                    <div
                      className={`flex flex-col gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 transition-opacity duration-200 ${
                        isFollowUpLoading ? "opacity-60" : "opacity-100"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-baseline gap-2">
                          <span className="text-xs text-[var(--color-muted)]">
                            Updated score
                          </span>
                          <span className="font-mono text-base font-medium tabular-nums text-[var(--color-fg)]">
                            {followUpResult.updated_score} / 100
                          </span>
                        </div>
                        <span
                          className={`rounded-md px-2 py-0.5 text-xs font-medium ${
                            followUpResult.resolved
                              ? "bg-[var(--color-positive-bg)] text-[var(--color-positive)]"
                              : "bg-[var(--color-warning-bg)] text-[var(--color-warning)]"
                          }`}
                        >
                          {followUpResult.resolved ? "Resolved" : "Needs more detail"}
                        </span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-sm bg-[var(--color-border)]">
                        <div
                          className="h-full w-full origin-left bg-[var(--color-accent)] transition-transform duration-300 ease-out"
                          style={{
                            transform: `scaleX(${Math.min(100, Math.max(0, followUpResult.updated_score)) / 100})`,
                          }}
                        />
                      </div>

                      <div className="flex flex-col gap-1">
                        <h4 className="text-xs font-medium text-[var(--color-muted)]">
                          Follow-up feedback
                        </h4>
                        <p className="text-sm leading-6 text-[var(--color-secondary)]">
                          {followUpResult.feedback}
                        </p>
                      </div>

                      <div className="rounded-md bg-[var(--color-bg)] p-3">
                        <h4 className="text-xs font-medium text-[var(--color-accent)]">
                          Next question
                        </h4>
                        <p className="mt-1 text-sm font-medium leading-6 text-[var(--color-fg)]">
                          {followUpResult.next_question}
                        </p>
                      </div>
                    </div>
                  )}
                </section>
              </div>
            ) : (
              <div className="my-auto flex flex-col gap-6 px-2 py-8">
                <div className="flex flex-col gap-2">
                  <span className="font-mono text-xs text-[var(--color-muted)]">
                    Feedback notebook
                  </span>
                  <h2 className="text-xl font-medium text-[var(--color-fg)]">
                    Your evaluation will appear here
                  </h2>
                  <p className="max-w-sm text-sm leading-6 text-[var(--color-secondary)]">
                    Choose a topic from the dropdown, explain it in your own words, and get an understanding score, missing concepts, and a follow-up question.
                  </p>
                </div>

                <ol className="flex flex-col gap-3 border-t border-[var(--color-border)] pt-5 text-sm text-[var(--color-secondary)]">
                  <li className="flex items-baseline gap-3">
                    <span className="font-mono text-xs text-[var(--color-accent)]">01</span>
                    <span>Pick one of the 16 CS topics and write how it works</span>
                  </li>
                  <li className="flex items-baseline gap-3">
                    <span className="font-mono text-xs text-[var(--color-accent)]">02</span>
                    <span>Review your score and any uncovered core concepts</span>
                  </li>
                  <li className="flex items-baseline gap-3">
                    <span className="font-mono text-xs text-[var(--color-accent)]">03</span>
                    <span>Answer the follow-up question to deepen your score</span>
                  </li>
                </ol>
              </div>
            )}
          </aside>
        </section>

        <footer className="border-t border-[var(--color-border)] pt-4 text-xs text-[var(--color-muted)]">
          Explain it, check what is missing, revise it
        </footer>
      </div>
    </main>
  );
}
