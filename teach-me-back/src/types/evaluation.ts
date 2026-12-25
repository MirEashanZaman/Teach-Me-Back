export interface EvaluationRequest {
  topic: string;
  explanation: string;
}

export interface EvaluationResponse {
  score: number;
  misconception_flag: boolean;
  missing_concepts: string[];
  feedback: string;
  follow_up_question: string;
}
