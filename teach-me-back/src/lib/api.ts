import type { EvaluationRequest, EvaluationResponse } from "../types/evaluation";

export type { EvaluationRequest, EvaluationResponse };

export interface FollowUpRequest {
  topic: string;
  explanation: string;
  student_question: string;
  answer: string;
}

export interface FollowUpResponse {
  updated_score: number;
  resolved: boolean;
  feedback: string;
  next_question: string;
}

export interface ApiErrorResponse {
  error: string;
}

export class ApiRequestError extends Error {
  readonly isOffline: boolean;
  readonly status?: number;

  constructor(message: string, options: { isOffline: boolean; status?: number }) {
    super(message);
    this.name = "ApiRequestError";
    this.isOffline = options.isOffline;
    this.status = options.status;
  }
}

const API_BASE_URL = "http://127.0.0.1:4000";

async function postJson<TRequest, TResponse>(
  path: string,
  payload: TRequest,
  offlineMessage: string,
): Promise<TResponse> {
  let response: Response;

  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiRequestError(offlineMessage, { isOffline: true });
  }

  if (!response.ok) {
    let errorMessage = `The service returned an error (${response.status}). Please try again.`;
    try {
      const body = (await response.json()) as Partial<ApiErrorResponse>;
      if (typeof body.error === "string" && body.error.trim().length > 0) {
        errorMessage = body.error.trim();
      }
    } catch {
      errorMessage = `The service returned an error (${response.status}). Please try again.`;
    }
    throw new ApiRequestError(errorMessage, {
      isOffline: false,
      status: response.status,
    });
  }

  return (await response.json()) as TResponse;
}

export function evaluateExplanation(request: EvaluationRequest): Promise<EvaluationResponse> {
  return postJson<EvaluationRequest, EvaluationResponse>(
    "/api/evaluate",
    request,
    "We couldn’t reach the Rust API at 127.0.0.1:4000. Showing a local offline estimate so you can keep exploring.",
  );
}

export function submitFollowUp(request: FollowUpRequest): Promise<FollowUpResponse> {
  return postJson<FollowUpRequest, FollowUpResponse>(
    "/api/follow-up",
    request,
    "We couldn’t reach the Rust API at 127.0.0.1:4000. Showing a local offline follow-up estimate.",
  );
}

export function buildOfflineEvaluationFallback(request: EvaluationRequest): EvaluationResponse {
  const topic = request.topic.trim() || "this topic";
  const explanation = request.explanation.trim();
  const explanationLower = explanation.toLowerCase();
  const words = explanation.split(/\s+/).filter(Boolean).length;
  const topicKeywords = topic
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2);
  const missingConcepts = topicKeywords.filter((keyword) => !explanationLower.includes(keyword));
  const covered = topicKeywords.length - missingConcepts.length;
  const coveragePoints = topicKeywords.length > 0 ? Math.round((covered / topicKeywords.length) * 35) : 20;
  const lengthPoints = Math.min(45, Math.round((Math.min(words, 50) / 50) * 45));
  const score = Math.min(90, Math.max(15, coveragePoints + lengthPoints));
  const misconceptionFlag = /\b(always|never|only|impossible)\b/i.test(explanation);

  return {
    score,
    missing_concepts: missingConcepts,
    misconception_flag: misconceptionFlag,
    feedback: `Offline fallback estimate: your explanation of ${topic} covers ${words} words${missingConcepts.length > 0 ? ` and could connect more directly to ${missingConcepts.join(", ")}` : " and references the core topic terms"}. Start the Rust API at 127.0.0.1:4000 for full scoring.`,
    follow_up_question: `Can you walk through a concrete example of ${topic} and explain why each step works?`,
  };
}

export function buildOfflineFollowUpFallback(
  request: FollowUpRequest,
  currentScore: number,
): FollowUpResponse {
  const topic = request.topic.trim() || "this topic";
  const answerWords = request.answer.trim().split(/\s+/).filter(Boolean).length;
  const resolved = answerWords >= 12;
  const boost = resolved ? Math.min(18, Math.floor(answerWords / 2) + 4) : answerWords > 0 ? 4 : 0;
  const updatedScore = Math.min(100, currentScore + boost);

  return {
    updated_score: updatedScore,
    resolved,
    feedback: resolved
      ? `Offline fallback estimate: your follow-up adds useful detail about ${topic}. Reconnect to the Rust API for full evaluation.`
      : `Offline fallback estimate: add a few more sentences connecting your reasoning directly to ${topic}.`,
    next_question: resolved
      ? `How would you apply ${topic} to a new edge case or example?`
      : `What specific example would best illustrate ${topic} here?`,
  };
}
