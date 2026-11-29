/**
 * Save one graded quiz answer (QZ-11).
 *
 * The review state (stage / graduation / retry schedule) is written first because it is what
 * the learner's next quiz depends on; the quizAttempts log is a separate, best-effort write.
 * Neither failure blocks the other, and a failed state write is reported to the UI so it can
 * show 「저장 실패」 instead of pretending the card was updated.
 */
export interface QuizOutcomeLike {
  status: string;
  stage: number;
  nextReviewAt: string;
}

export interface QuizAttemptInput {
  mistakeId: string;
  mode: "speak" | "type";
  answer: string;
  passed: boolean;
  feedback: string;
  createdAt: string;
}

export interface QuizPersistDeps {
  recordOutcome(userId: string, mistakeId: string, passed: boolean): Promise<QuizOutcomeLike>;
  saveAttempt(userId: string, attempt: QuizAttemptInput): Promise<unknown>;
}

export interface QuizPersistResult {
  stateSaved: boolean;
  attemptSaved: boolean;
  outcome?: QuizOutcomeLike;
}

export async function persistQuizResult(
  deps: QuizPersistDeps,
  userId: string,
  attempt: QuizAttemptInput
): Promise<QuizPersistResult> {
  const result: QuizPersistResult = { stateSaved: false, attemptSaved: false };
  try {
    result.outcome = await deps.recordOutcome(userId, attempt.mistakeId, attempt.passed);
    result.stateSaved = true;
  } catch (err) {
    console.warn("[Quiz] could not save mistake state:", err);
  }
  try {
    await deps.saveAttempt(userId, attempt);
    result.attemptSaved = true;
  } catch (err) {
    console.warn("[Quiz] could not save quiz attempt:", err);
  }
  return result;
}
