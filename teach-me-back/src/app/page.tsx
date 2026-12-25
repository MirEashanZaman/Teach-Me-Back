"use client";

import { useState, type FormEvent } from "react";
import type { EvaluationRequest, EvaluationResponse } from "../types/evaluation";

const evaluateApiUrl = "http://127.0.0.1:4000/api/evaluate";
const followUpApiUrl = "http://127.0.0.1:4000/api/follow-up";

interface FollowUpRequest {
  topic: string;
  explanation: string;
  student_question: string;
  answer: string;
}

interface FollowUpResponse {
  updated_score: number;
  resolved: boolean;
  feedback: string;
  next_question: string;
}

export default function Home() {
  const [topic, setTopic] = useState("Binary Search");
  const [explanation, setExplanation] = useState("");
  const [evaluation, setEvaluation] = useState<EvaluationResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [followUpAnswer, setFollowUpAnswer] = useState("");
  const [followUpResult, setFollowUpResult] = useState<FollowUpResponse | null>(null);
  const [isFollowUpLoading, setIsFollowUpLoading] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);

  async function handleEvaluate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setEvaluation(null);
    setFollowUpAnswer("");
    setFollowUpResult(null);
    setFollowUpError(null);
    setIsLoading(true);

    const request: EvaluationRequest = { topic: topic.trim(), explanation: explanation.trim() };

    try {
      const response = await fetch(evaluateApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        throw new Error(`The evaluation service returned an error (${response.status}). Please try again.`);
      }

      const result: EvaluationResponse = await response.json();
      setEvaluation(result);
    } catch {
      setError("We couldn’t reach the evaluation service. Make sure the Rust API is running at 127.0.0.1:4000, then try again.");
    } finally {
      setIsLoading(false);
    }
  }

  async function handleFollowUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!evaluation) {
      return;
    }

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
      const response = await fetch(followUpApiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });

      if (!response.ok) {
        throw new Error(`The follow-up service returned an error (${response.status}). Please try again.`);
      }

      const result: FollowUpResponse = await response.json();
      setFollowUpResult(result);
      setFollowUpAnswer("");
    } catch {
      setFollowUpError("We couldn’t reach the follow-up service. Make sure the Rust API is running at 127.0.0.1:4000, then try again.");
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

              <label htmlFor="topic" className="flex flex-col gap-2 text-sm font-bold">
                Topic
                <input
                  id="topic"
                  name="topic"
                  value={topic}
                  onChange={(event) => setTopic(event.target.value)}
                  required
                  className="h-12 rounded-xl border border-[var(--color-border)] bg-white px-4 text-base font-normal outline-none transition focus:border-[var(--color-ring)] focus:ring-2 focus:ring-[var(--color-ring)]/20"
                  placeholder="What are you learning?"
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

          <aside aria-live="polite" className="flex min-h-96 flex-col rounded-3xl border border-[var(--color-border)] bg-white p-5 shadow-[0_18px_55px_color-mix(in_srgb,var(--color-fg)_8%,transparent)] sm:p-7">
            {error ? (
              <div role="alert" className="my-auto rounded-2xl border border-[var(--color-destructive)]/25 bg-[var(--color-destructive)]/5 p-5">
                <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-[var(--color-destructive)]/10 text-lg font-bold text-[var(--color-destructive)]">!</div>
                <h2 className="text-lg font-bold">Couldn’t get your feedback</h2>
                <p className="mt-2 text-sm leading-6 text-[var(--color-muted-fg)]">{error}</p>
              </div>
            ) : evaluation ? (
              <div className="flex flex-col gap-6">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm font-semibold text-[var(--color-muted-fg)]">Your learning snapshot</p>
                    <h2 className="mt-1 text-2xl font-bold">{topic.trim()}</h2>
                  </div>
                  <span className={`rounded-full px-3 py-1.5 text-xs font-bold ${evaluation.misconception_flag ? "bg-[var(--color-accent)]/15 text-[var(--color-fg)]" : "bg-[var(--color-secondary)]/20 text-[var(--color-fg)]"}`}>
                    {evaluation.misconception_flag ? "Misconception found" : "On the right track"}
                  </span>
                </div>

                <div className="flex items-center gap-5 rounded-2xl bg-[var(--color-muted)] p-5">
                  <div className="flex size-20 shrink-0 items-center justify-center rounded-full border-4 border-[var(--color-primary)] bg-white text-2xl font-bold">{evaluation.score}<span className="text-sm">/100</span></div>
                  <div>
                    <h3 className="font-bold">Understanding score</h3>
                    <p className="mt-1 text-sm leading-5 text-[var(--color-muted-fg)]">A starting point for your next step, not a final grade.</p>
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
                        <li key={concept} className="rounded-full border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 text-xs font-semibold">{concept}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-sm text-[var(--color-muted-fg)]">No key concepts missing. Nice work!</p>
                  )}
                </section>

                <section className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg)] p-4">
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
                    <div role="alert" className="mt-4 rounded-xl border border-[var(--color-destructive)]/25 bg-[var(--color-destructive)]/5 p-3.5 text-sm">
                      <p className="font-bold text-[var(--color-destructive)]">Couldn’t submit follow-up</p>
                      <p className="mt-1 leading-5 text-[var(--color-muted-fg)]">{followUpError}</p>
                    </div>
                  )}

                  {followUpResult && (
                    <div className="mt-4 flex flex-col gap-3 rounded-xl border border-[var(--color-border)] bg-white p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-baseline gap-2">
                          <span className="text-xs font-bold uppercase tracking-wider text-[var(--color-muted-fg)]">Updated score</span>
                          <span className="text-lg font-bold text-[var(--color-fg)]">{followUpResult.updated_score}/100</span>
                        </div>
                        <span className={`rounded-full px-3 py-1 text-xs font-bold ${followUpResult.resolved ? "bg-[var(--color-secondary)]/20 text-[var(--color-fg)]" : "bg-[var(--color-accent)]/15 text-[var(--color-fg)]"}`}>
                          {followUpResult.resolved ? "Resolved" : "Needs more detail"}
                        </span>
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
              <div className="my-auto flex flex-col items-center px-4 py-12 text-center">
                <div className="mb-5 flex size-16 items-center justify-center rounded-2xl bg-[var(--color-bg)] text-2xl font-bold text-[var(--color-ring)]">?</div>
                <h2 className="text-xl font-bold">Your feedback will appear here</h2>
                <p className="mt-2 max-w-sm text-sm leading-6 text-[var(--color-muted-fg)]">Share your explanation to get a score, specific feedback, and a question that helps you go further.</p>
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
