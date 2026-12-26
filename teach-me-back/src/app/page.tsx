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
    setError(null);
    setOfflineWarning(null);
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
        ? "Restored previous offline fallback estimate. Start the Rust API at 127.0.0.1:4000 for live scoring."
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
            : "We couldn’t complete your evaluation. Please try again.",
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
            : "We couldn’t submit your follow-up answer. Please try again.",
        );
      }
    } finally {
      setIsFollowUpLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-[var(--color-bg)] text-[var(--color-fg)]">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-5 py-8 sm:px-8 sm:py-12">
        <header className="flex flex-col gap-7 border-b border-[var(--color-border)] pb-7 sm:flex-row sm:items-center sm:justify-between">
          <a href="#main" className="flex w-fit items-center gap-3 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--color-ring)]">
            <span className="flex size-11 items-center justify-center rounded-2xl bg-[var(--color-primary)] text-lg font-bold text-[var(--color-on-primary)]">TB</span>
            <span className="text-lg font-bold tracking-tight">Teach Me Back</span>
          </a>
          <div className="flex items-center gap-2 text-sm font-medium text-[var(--color-muted-fg)]">
            <span className="size-2 rounded-full bg-[var(--color-secondary)]" />
            Learning workspace
          </div>
        </header>

        <section id="main" className="grid gap-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(360px,0.95fr)] lg:gap-12">
          <div className="flex flex-col gap-7">
            <div className="max-w-xl">
              <p className="mb-3 text-sm font-bold uppercase tracking-[0.16em] text-[var(--color-ring)]">Learn by explaining</p>
              <h1 className="text-4xl font-bold leading-tight tracking-tight sm:text-5xl">Your words reveal what you know.</h1>
              <p className="mt-4 text-lg leading-8 text-[var(--color-muted-fg)]">Explain a concept in your own words. Get thoughtful feedback on what’s clear and what to explore next.</p>
            </div>

            <form onSubmit={handleEvaluate} className="flex flex-col gap-5 rounded-3xl border border-[var(--color-border)] bg-white p-5 shadow-[0_18px_55px_color-mix(in_srgb,var(--color-fg)_8%,transparent)] sm:p-7">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-xl font-bold">Your explanation</h2>
                <span className="rounded-full bg-[var(--color-muted)] px-3 py-1 text-xs font-semibold text-[var(--color-muted-fg)]">Step 1 of 2</span>
              </div>

              <div className="flex flex-col gap-2">
                <label htmlFor="topic-select" className="flex flex-col gap-2 text-sm font-bold">
                  Choose a topic
                  <select
                    id="topic-select"
                    name="topicSelect"
                    value={topic}
                    required
                    onChange={(event) => handleSelectTopic(event.target.value)}
                    className={`h-12 cursor-pointer rounded-xl border border-[var(--color-border)] bg-white px-4 text-base font-normal outline-none transition focus:border-[var(--color-ring)] focus:ring-2 focus:ring-[var(--color-ring)]/20 ${
                      topic ? "text-[var(--color-fg)]" : "text-[var(--color-muted-fg)]"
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
                </label>
                <span className="text-xs font-normal text-[var(--color-muted-fg)]">Select a supported topic to evaluate.</span>
              </div>

              <label htmlFor="topic" className="flex flex-col gap-2 text-sm font-bold">
                Selected topic
                <input
                  id="topic"
                  name="topic"
                  value={topic}
                  readOnly
                  required
                  aria-readonly="true"
                  className="h-12 cursor-default rounded-xl border border-[var(--color-border)] bg-[var(--color-bg)] px-4 text-base font-medium text-[var(--color-fg)] outline-none transition focus:border-[var(--color-ring)] focus:ring-2 focus:ring-[var(--color-ring)]/20"
                  placeholder="Select topic"
                />
              </label>

              <label htmlFor="explanation" className="flex flex-col gap-2 text-sm font-bold">
                Explain it in your own words
                <textarea
                  id="explanation"
                  name="explanation"
                  value={explanation}
                  onChange={(event) => setExplanation(event.target.value)}
                  required
                  minLength={10}
                  rows={8}
                  className="resize-y rounded-xl border border-[var(--color-border)] bg-white px-4 py-3 text-base font-normal leading-7 outline-none transition placeholder:text-[var(--color-muted-fg)]/70 focus:border-[var(--color-ring)] focus:ring-2 focus:ring-[var(--color-ring)]/20"
                  placeholder="Describe how it works, as if you were teaching a friend…"
                />
                <span className="font-normal text-[var(--color-muted-fg)]">A few sentences is a great place to start.</span>
              </label>

              <button
                type="submit"
                disabled={isLoading || !topic.trim() || explanation.trim().length < 10}
                className="flex min-h-13 cursor-pointer items-center justify-center gap-2 rounded-xl bg-[var(--color-primary)] px-5 py-3 font-bold text-[var(--color-on-primary)] transition hover:bg-[var(--color-ring)] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-ring)] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoading ? (
                  <>
                    <span className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent" />
                    Reviewing your explanation…
                  </>
                ) : (
                  <>
                    Evaluate Explanation
                    <span aria-hidden="true">→</span>
                  </>
                )}
              </button>
            </form>
          </div>

          <aside aria-live="polite" className="flex min-h-96 flex-col rounded-3xl border border-[var(--color-border)] bg-white p-5 shadow-[0_18px_55px_color-mix(in_srgb,var(--color-fg)_8%,transparent)] transition-all duration-300 sm:p-7">
            {isLoading ? (
              <div className="flex flex-1 flex-col justify-center gap-6 py-4" aria-busy="true">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex flex-col gap-2">
                    <div className="h-3.5 w-32 animate-pulse rounded-full bg-[var(--color-muted)]" />
                    <div className="h-7 w-44 animate-pulse rounded-lg bg-[var(--color-muted)]" />
                  </div>
                  <div className="h-7 w-28 animate-pulse rounded-full bg-[var(--color-muted)]" />
                </div>

                <div className="flex items-center gap-5 rounded-2xl bg-[var(--color-muted)]/70 p-5">
                  <div className="size-20 shrink-0 animate-pulse rounded-full border-4 border-[var(--color-border)] bg-white" />
                  <div className="flex flex-1 flex-col gap-2.5">
                    <div className="h-4 w-36 animate-pulse rounded-full bg-[var(--color-border)]/70" />
                    <div className="h-3 w-full animate-pulse rounded-full bg-[var(--color-border)]/50" />
                    <div className="h-2 w-3/4 animate-pulse rounded-full bg-[var(--color-border)]/40" />
                  </div>
                </div>

                <div className="flex flex-col gap-2.5">
                  <div className="h-3.5 w-20 animate-pulse rounded-full bg-[var(--color-muted)]" />
                  <div className="h-3.5 w-full animate-pulse rounded-full bg-[var(--color-muted)]/80" />
                  <div className="h-3.5 w-5/6 animate-pulse rounded-full bg-[var(--color-muted)]/60" />
                </div>

                <p className="text-center text-sm font-medium text-[var(--color-muted-fg)]">Analyzing your explanation for key concepts and clarity…</p>
              </div>
            ) : error ? (
              <div role="alert" className="my-auto rounded-2xl border border-[var(--color-destructive)]/25 bg-[var(--color-destructive)]/5 p-5 transition-all duration-300">
                <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-[var(--color-destructive)]/10 text-lg font-bold text-[var(--color-destructive)]">!</div>
                <h2 className="text-lg font-bold">Couldn’t get your feedback</h2>
                <p className="mt-2 text-sm leading-6 text-[var(--color-muted-fg)]">{error}</p>
                {previousSnapshot && (
                  <button
                    type="button"
                    onClick={handleRestorePrevious}
                    className="mt-4 cursor-pointer rounded-lg border border-[var(--color-border)] bg-white px-3 py-1.5 text-xs font-semibold text-[var(--color-fg)] transition hover:border-[var(--color-ring)] hover:bg-[var(--color-muted)]"
                  >
                    Restore previous
                  </button>
                )}
              </div>
            ) : evaluation ? (
              <div className="flex flex-col gap-6 transition-all duration-300 ease-out">
                {offlineWarning && (
                  <div role="alert" className="rounded-2xl border border-[var(--color-accent)] bg-[var(--color-accent)]/20 p-4 text-sm transition-all duration-300">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-bold text-[var(--color-fg)]">API offline</p>
                      <span className="rounded-full bg-white/80 px-2.5 py-0.5 text-xs font-bold text-[var(--color-fg)]">Offline fallback</span>
                    </div>
                    <p className="mt-1 leading-5 text-[var(--color-muted-fg)]">{offlineWarning}</p>
                  </div>
                )}

                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-[var(--color-muted-fg)]">Your learning snapshot</p>
                      {isOfflineFallback && (
                        <span className="rounded-full border border-[var(--color-border)] bg-[var(--color-accent)]/25 px-2.5 py-0.5 text-xs font-bold text-[var(--color-fg)]">
                          Offline fallback
                        </span>
                      )}
                    </div>
                    <h2 className="mt-1 text-2xl font-bold">{topic.trim()}</h2>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <span className={`rounded-full px-3 py-1.5 text-xs font-bold transition-colors duration-300 ${evaluation.misconception_flag ? "bg-[var(--color-accent)]/25 text-[var(--color-fg)]" : "bg-[var(--color-secondary)]/20 text-[var(--color-fg)]"}`}>
                      {evaluation.misconception_flag ? "Misconception found" : "On the right track"}
                    </span>
                    {previousSnapshot && (
                      <button
                        type="button"
                        onClick={handleRestorePrevious}
                        className="cursor-pointer rounded-full border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1 text-xs font-semibold text-[var(--color-muted-fg)] transition hover:border-[var(--color-ring)] hover:text-[var(--color-fg)]"
                      >
                        Restore previous
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-5 rounded-2xl border border-[var(--color-border)]/70 bg-[var(--color-muted)] p-5 transition-all duration-300 ease-out">
                  <div className="flex size-20 shrink-0 items-center justify-center rounded-full border-4 border-[var(--color-primary)] bg-white text-2xl font-bold shadow-xs transition-transform duration-300">
                    {followUpResult ? followUpResult.updated_score : evaluation.score}
                    <span className="text-sm font-semibold text-[var(--color-muted-fg)]">/100</span>
                  </div>
                  <div className="flex flex-1 flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-bold">Understanding score</h3>
                      {followUpResult && followUpResult.updated_score > evaluation.score && (
                        <span className="rounded-full bg-[var(--color-secondary)]/25 px-2.5 py-0.5 text-xs font-bold text-[var(--color-primary)] transition-all duration-300">
                          +{followUpResult.updated_score - evaluation.score} after follow-up
                        </span>
                      )}
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-white/90">
                      <div
                        className="h-full rounded-full bg-[var(--color-primary)] transition-all duration-500 ease-out"
                        style={{ width: `${Math.min(100, Math.max(0, followUpResult ? followUpResult.updated_score : evaluation.score))}%` }}
                      />
                    </div>
                    <p className="text-xs leading-5 text-[var(--color-muted-fg)]">A starting point for your next step, not a final grade.</p>
                  </div>
                </div>

                <section>
                  <h3 className="text-sm font-bold">Feedback</h3>
                  <p className="mt-2 text-sm leading-6 text-[var(--color-muted-fg)]">{evaluation.feedback}</p>
                </section>

                <section>
                  <h3 className="text-sm font-bold">Concepts to explore</h3>
                  {evaluation.missing_concepts.length > 0 ? (
                    <ul className="mt-3 flex flex-wrap gap-2">
                      {evaluation.missing_concepts.map((concept) => (
                        <li key={concept} className="rounded-full border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 text-xs font-semibold transition-colors duration-200">{concept}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-sm text-[var(--color-muted-fg)]">No key concepts missing. Nice work!</p>
                  )}
                </section>

                <section className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg)] p-4 transition-all duration-300">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-bold uppercase tracking-wider text-[var(--color-ring)]">A question to think about</p>
                    <span className="rounded-full bg-[var(--color-muted)] px-2.5 py-0.5 text-xs font-semibold text-[var(--color-muted-fg)]">Step 2 of 2</span>
                  </div>
                  <p className="mt-2 text-sm font-semibold leading-6">{followUpResult?.next_question ?? evaluation.follow_up_question}</p>

                  <form onSubmit={handleFollowUp} className="mt-4 flex flex-col gap-3">
                    <label htmlFor="follow-up-answer" className="flex flex-col gap-1.5 text-xs font-bold text-[var(--color-fg)]">
                      Your follow-up answer
                      <textarea
                        id="follow-up-answer"
                        name="followUpAnswer"
                        value={followUpAnswer}
                        onChange={(event) => setFollowUpAnswer(event.target.value)}
                        required
                        rows={4}
                        className="resize-y rounded-xl border border-[var(--color-border)] bg-white px-3.5 py-2.5 text-sm font-normal leading-6 outline-none transition placeholder:text-[var(--color-muted-fg)]/70 focus:border-[var(--color-ring)] focus:ring-2 focus:ring-[var(--color-ring)]/20"
                        placeholder="Answer the follow-up question in a couple of sentences…"
                      />
                    </label>

                    <button
                      type="submit"
                      disabled={isFollowUpLoading || !followUpAnswer.trim()}
                      className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-[var(--color-primary)] px-4 py-2.5 text-sm font-bold text-[var(--color-on-primary)] transition hover:bg-[var(--color-ring)] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-ring)] disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {isFollowUpLoading ? (
                        <>
                          <span className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent" />
                          Checking your follow-up…
                        </>
                      ) : (
                        <>
                          Submit Follow-Up
                          <span aria-hidden="true">→</span>
                        </>
                      )}
                    </button>
                  </form>

                  {followUpError && (
                    <div role="alert" className="mt-4 rounded-xl border border-[var(--color-destructive)]/25 bg-[var(--color-destructive)]/5 p-3.5 text-sm transition-all duration-300">
                      <p className="font-bold text-[var(--color-destructive)]">Couldn’t submit follow-up</p>
                      <p className="mt-1 leading-5 text-[var(--color-muted-fg)]">{followUpError}</p>
                    </div>
                  )}

                  {isFollowUpLoading && !followUpResult && (
                    <div className="mt-4 flex flex-col gap-3 rounded-xl border border-[var(--color-border)] bg-white p-4 transition-all duration-300" aria-busy="true">
                      <div className="flex items-center justify-between gap-2">
                        <div className="h-4 w-28 animate-pulse rounded-full bg-[var(--color-muted)]" />
                        <div className="h-6 w-24 animate-pulse rounded-full bg-[var(--color-muted)]" />
                      </div>
                      <div className="h-3.5 w-full animate-pulse rounded-full bg-[var(--color-muted)]/80" />
                      <div className="h-3.5 w-4/5 animate-pulse rounded-full bg-[var(--color-muted)]/60" />
                      <p className="text-xs font-medium text-[var(--color-muted-fg)]">Updating your score and next question…</p>
                    </div>
                  )}

                  {followUpResult && (
                    <div className={`mt-4 flex flex-col gap-3 rounded-xl border border-[var(--color-border)] bg-white p-4 shadow-xs transition-all duration-300 ease-out ${isFollowUpLoading ? "opacity-60" : "opacity-100"}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-xs font-bold uppercase tracking-wider text-[var(--color-muted-fg)]">Updated score</span>
                          <span className="text-lg font-bold text-[var(--color-fg)]">{followUpResult.updated_score}/100</span>
                          {isOfflineFallback && (
                            <span className="rounded-full bg-[var(--color-accent)]/25 px-2 py-0.5 text-[11px] font-bold text-[var(--color-fg)]">
                              Offline fallback
                            </span>
                          )}
                        </div>
                        <span className={`rounded-full px-3 py-1 text-xs font-bold transition-colors duration-300 ${followUpResult.resolved ? "bg-[var(--color-secondary)]/20 text-[var(--color-fg)]" : "bg-[var(--color-accent)]/25 text-[var(--color-fg)]"}`}>
                          {followUpResult.resolved ? "Resolved" : "Needs more detail"}
                        </span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--color-ring)] transition-all duration-500 ease-out"
                          style={{ width: `${Math.min(100, Math.max(0, followUpResult.updated_score))}%` }}
                        />
                      </div>

                      <div>
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--color-muted-fg)]">Follow-up feedback</h4>
                        <p className="mt-1 text-sm leading-6 text-[var(--color-muted-fg)]">{followUpResult.feedback}</p>
                      </div>

                      <div className="rounded-lg bg-[var(--color-bg)] p-3">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--color-ring)]">Next question</h4>
                        <p className="mt-1 text-sm font-semibold leading-6">{followUpResult.next_question}</p>
                      </div>
                    </div>
                  )}
                </section>
              </div>
            ) : (
              <div className="my-auto flex flex-col items-center px-4 py-12 text-center transition-all duration-300">
                <div className="mb-5 flex size-16 items-center justify-center rounded-2xl bg-[var(--color-bg)] text-2xl font-bold text-[var(--color-ring)]">?</div>
                <h2 className="text-xl font-bold">Your feedback will appear here</h2>
                <p className="mt-2 max-w-sm text-sm leading-6 text-[var(--color-muted-fg)]">Pick a sample topic or type your own, explain it in your own words, and get an understanding score, missing concepts, and a follow-up question.</p>
                <div className="mt-6 flex flex-wrap items-center justify-center gap-2 text-xs font-semibold text-[var(--color-muted-fg)]">
                  <span className="rounded-full bg-[var(--color-muted)] px-3 py-1">1. Explain a topic</span>
                  <span className="rounded-full bg-[var(--color-muted)] px-3 py-1">2. Review your score</span>
                  <span className="rounded-full bg-[var(--color-muted)] px-3 py-1">3. Answer a follow-up</span>
                </div>
              </div>
            )}
          </aside>
        </section>

        <footer className="border-t border-[var(--color-border)] pt-5 text-center text-xs text-[var(--color-muted-fg)]">
          Explain it. Understand it. Remember it.
        </footer>
      </div>
    </main>
  );
}
