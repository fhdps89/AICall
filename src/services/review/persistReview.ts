import type { MistakeData, SessionReviewData, SttFinalData } from "../firebase/db";
import { callSideEffects } from "../../data/qaMode";
import { keepKnownIds } from "./reviewRules";
import { outcomeItems } from "./reviewView";

export interface PersistReviewDeps {
  deleteCallMistakesForSession(userId: string, sessionId: string): Promise<number>;
  saveCallMistakes(userId: string, docs: MistakeData[]): Promise<string[]>;
  applyCallMistakeUpdates(
    userId: string,
    used: string[],
    repeated: string[]
  ): Promise<{ graduatedCount: number; reopenedCount: number }>;
  saveSessionReview(
    userId: string,
    sessionId: string,
    review: SessionReviewData,
    stt: SttFinalData
  ): Promise<void>;
  advanceGoalAfterCompletedCall(
    userId: string,
    goalId: string,
    lessonIndex: number
  ): Promise<"advanced" | "noop">;
  markSessionB5Applied?: (userId: string, sessionId: string, appliedAt: string) => Promise<void>;
  setSessionAdvancePending?: (userId: string, sessionId: string, pending: boolean) => Promise<void>;
  updateSessionReviewFields?: (
    userId: string,
    sessionId: string,
    fields: { lessonAdvanced?: boolean }
  ) => Promise<void>;
}

export interface PersistReviewInput {
  userId: string;
  sessionId: string;
  goalId: string;
  lessonIndex: number;
  lessonTitle: string;
  review: SessionReviewData;
  sttFinal: SttFinalData;
  sourceStt: string;
  isQa: boolean;
  canAdvanceGoal?: boolean;
  session?: { b5AppliedAt?: string; advancePending?: boolean };
  tomorrow: string;
  nowIso: string;
  reviewingMistakes: MistakeData[];
  graduatedMistakes: MistakeData[];
}

/**
 * Persist post-call review outcomes while isolating QA calls from user progress,
 * mistake storage, and graduation/reopen updates.
 */
export async function persistReviewOutcome(
  deps: PersistReviewDeps,
  input: PersistReviewInput
): Promise<{ review: SessionReviewData; mistakeDocs: MistakeData[]; advancePending?: boolean }> {
  const {
    userId,
    sessionId,
    goalId,
    lessonIndex,
    lessonTitle,
    sttFinal,
    sourceStt,
    isQa,
    tomorrow,
    nowIso,
    reviewingMistakes,
    graduatedMistakes,
  } = input;

  const review: SessionReviewData = { ...input.review };
  const effects = callSideEffects(isQa);

  const mistakeSource: MistakeData["source"] = isQa ? "qa" : "call";
  const toDoc = (
    m: { myPhrase: string; naturalPhrase: string; reason: string; sourceStt?: string },
    source: MistakeData["source"]
  ): MistakeData => ({
    myPhrase: m.myPhrase,
    naturalPhrase: m.naturalPhrase,
    reason: m.reason,
    sourceStt: m.sourceStt || sourceStt,
    stage: 1,
    status: "reviewing",
    nextReviewAt: tomorrow,
    nextReviewDate: tomorrow,
    source,
    sessionId,
    goalId,
    lessonIndex,
    lessonTitle,
    createdAt: nowIso,
  });

  const primaryEntries = (review.mistakes || [])
    .map((m, index) => ({ item: m, index }))
    .filter(({ item }) => item && item.unverified !== true);
  const extras = Array.isArray(review.extraMistakes) ? review.extraMistakes : [];
  const extraEntries = isQa
    ? []
    : extras
        .map((m, index) => ({ item: m, index }))
        .filter(({ item }) => item && item.unverified !== true);
  const primaryDocs: MistakeData[] = primaryEntries.map(({ item }) => toDoc(item, mistakeSource));
  const extraDocs: MistakeData[] = extraEntries.map(({ item }) => toDoc(item, "transcript_analysis"));
  const mistakeDocs: MistakeData[] = [...primaryDocs, ...extraDocs];

  if (effects.saveMistakes) {
    try {
      // Re-running the review for the same call replaces what that run saved instead of adding duplicates.
      const removed = await deps.deleteCallMistakesForSession(userId, sessionId);
      if (removed > 0) {
        console.log(`[ReviewPipeline] Replaced ${removed} mistakes from an earlier review of this call.`);
      }
      if (mistakeDocs.length > 0) {
        const ids = await deps.saveCallMistakes(userId, mistakeDocs);
        // Keep each mistake's id in the saved review, so 「이건 내가 한 말이 아니에요」 can remove it.
        const primaryIdByIndex = new Map<number, string>();
        primaryEntries.forEach(({ index }, i) => {
          if (ids[i]) primaryIdByIndex.set(index, ids[i]);
        });
        review.mistakes = (review.mistakes || []).map((m, idx) =>
          primaryIdByIndex.has(idx) ? { ...m, id: primaryIdByIndex.get(idx) } : m
        );
        if (extraDocs.length > 0) {
          const extraIdByIndex = new Map<number, string>();
          extraEntries.forEach(({ index }, i) => {
            const id = ids[primaryDocs.length + i];
            if (id) extraIdByIndex.set(index, id);
          });
          review.extraMistakes = extras.map((m, idx) =>
            extraIdByIndex.has(idx) ? { ...m, id: extraIdByIndex.get(idx) } : m
          );
        }
        console.log(`[ReviewPipeline] Saved ${mistakeDocs.length} new mistakes to mistakes collection.`);
      }
      review.mistakesSaved = true;
    } catch (mistakeErr) {
      review.mistakesSaved = false;
      console.error("[ReviewPipeline] Failed to save mistakes collection:", mistakeErr);
    }
  } else {
    delete review.mistakesSaved;
  }

  // B-5: filter model-returned IDs against known pools regardless of QA mode
  const usedList = keepKnownIds(
    review.usedCorrectly,
    reviewingMistakes.map((m) => m.id)
  );
  const repeatedList = keepKnownIds(
    review.repeatedMistakes,
    graduatedMistakes.map((m) => m.id)
  );
  review.usedCorrectly = usedList;
  review.repeatedMistakes = repeatedList;

  if (effects.applyMistakeOutcomes) {
    try {
      review.usedCorrectlyItems = outcomeItems(usedList, reviewingMistakes).map((m) => ({
        id: m.id || "",
        myPhrase: m.myPhrase || "",
        naturalPhrase: m.naturalPhrase || "",
      }));
      review.repeatedItems = outcomeItems(repeatedList, graduatedMistakes).map((m) => ({
        id: m.id || "",
        myPhrase: m.myPhrase || "",
        naturalPhrase: m.naturalPhrase || "",
      }));
      if (!input.session?.b5AppliedAt && (usedList.length > 0 || repeatedList.length > 0)) {
        const updateResult = await deps.applyCallMistakeUpdates(userId, usedList, repeatedList);
        await deps.markSessionB5Applied?.(userId, sessionId, nowIso).catch((err) => {
          console.warn("[ReviewPipeline] markSessionB5Applied error:", err);
        });
        console.log(
          `[ReviewPipeline] Applied B-5 mistake updates: ${updateResult.graduatedCount} graduated, ${updateResult.reopenedCount} reopened.`
        );
      }
    } catch (b5Err) {
      console.error("[ReviewPipeline] Failed to apply B-5 usedCorrectly/repeatedMistakes:", b5Err);
    }
  } else {
    review.usedCorrectlyItems = [];
    review.repeatedItems = [];
  }

  const canAdvanceGoal = input.canAdvanceGoal ?? true;
  const shouldAdvance = effects.advanceLesson && canAdvanceGoal;
  if (effects.advanceLesson) {
    review.lessonAdvanced = false;
  } else {
    delete review.lessonAdvanced;
  }

  if (isQa) {
    review.qaCall = true;
  } else {
    delete review.qaCall;
  }
  delete review.reviewSaved;

  let advancePending: boolean | undefined;
  try {
    await deps.saveSessionReview(userId, sessionId, review, sttFinal);
    console.log(`[ReviewPipeline] Updated session ${sessionId} to status 'done' with review report.`);
    if (shouldAdvance) {
      try {
        const advResult = await deps.advanceGoalAfterCompletedCall(userId, goalId, lessonIndex);
        if (advResult === "advanced") {
          review.lessonAdvanced = true;
          await deps.updateSessionReviewFields?.(userId, sessionId, { lessonAdvanced: true }).catch((err) => {
            console.warn("[ReviewPipeline] updateSessionReviewFields error:", err);
          });
        } else {
          review.lessonAdvanced = false;
        }
      } catch (advErr) {
        console.warn("[ReviewPipeline] advanceGoalAfterCompletedCall error:", advErr);
        review.lessonAdvanced = false;
        advancePending = true;
        await deps.setSessionAdvancePending?.(userId, sessionId, true).catch((err) => {
          console.warn("[ReviewPipeline] setSessionAdvancePending error:", err);
        });
      }
    }
  } catch (saveErr) {
    review.reviewSaved = false;
    console.error("[ReviewPipeline] Failed to save session review:", saveErr);
  }

  return { review, mistakeDocs, ...(advancePending ? { advancePending } : {}) };
}
