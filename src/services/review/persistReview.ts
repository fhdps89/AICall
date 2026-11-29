import type { MistakeData, SessionReviewData, SttFinalData } from "../firebase/db";
import { callSideEffects } from "../../data/qaMode";
import { keepKnownIds } from "./reviewRules";
import { outcomeItems } from "./reviewView";
import { parseUsedCorrectly, verifiedUsedCorrectly } from "./usedCorrectly";
import { mistakeDedupeKey } from "../mistakes/mistakeTransition";
import { buildWeakPointLines, weakPointFieldForGoal, type WeakPointField } from "../../data/weakPoints";

export interface PersistReviewDeps {
  deleteCallMistakesForSession(userId: string, sessionId: string): Promise<number>;
  saveCallMistakes(userId: string, docs: MistakeData[]): Promise<string[]>;
  applyCallMistakeUpdates(
    userId: string,
    used: string[],
    repeated: string[]
  ): Promise<{ graduatedCount: number; reopenedCount: number; promotedCount?: number }>;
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
  ): Promise<"advanced" | "completed" | "noop">;
  markSessionB5Applied?: (userId: string, sessionId: string, appliedAt: string) => Promise<void>;
  setSessionAdvancePending?: (userId: string, sessionId: string, pending: boolean) => Promise<void>;
  updateSessionReviewFields?: (
    userId: string,
    sessionId: string,
    fields: { lessonAdvanced?: boolean; trackCompleted?: boolean }
  ) => Promise<void>;
  /**
   * PG-09: writes the track's recent weak-point lines to the profile. Returns null (and writes nothing) when the
   * learner has their own text for that track: the manual value always wins.
   */
  saveAutoWeakPoints?: (
    userId: string,
    field: WeakPointField,
    text: string
  ) => Promise<{ field: WeakPointField; text: string } | null>;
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
  /**
   * What the learner said in this call (final + partial transcripts + live user turns). A
   * `usedCorrectly` claim only counts when its evidence sentence is found here; defaults to
   * `sttFinal.transcript`.
   */
  validationCorpus?: string;
  isQa: boolean;
  canAdvanceGoal?: boolean;
  /**
   * PG-02: false when the call was too short to count as the lesson done (see
   * `shouldAdvanceLesson`). The lesson then stays the same and the review says so. Defaults to true.
   */
  advanceEligible?: boolean;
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
): Promise<{
  review: SessionReviewData;
  mistakeDocs: MistakeData[];
  advancePending?: boolean;
  mergedMistakeIds?: string[];
  weakPointsUpdate?: { field: WeakPointField; text: string };
}> {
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

  // QZ-13: a mistake the learner already has in the reviewing pool is not saved again; the
  // existing document is reopened (call_repeated) instead. QA calls save nothing, so skip it there.
  const poolByKey = new Map<string, string>();
  if (effects.saveMistakes) {
    for (const m of reviewingMistakes) {
      if (!m?.id || m.source === "qa") continue;
      // Docs from an earlier review of this same call are deleted and re-created below; merging
      // into one of them would point at a deleted doc and lose the mistake on a re-run.
      if (m.sessionId && m.sessionId === sessionId) continue;
      const key = mistakeDedupeKey(m);
      if (key && !poolByKey.has(key)) poolByKey.set(key, m.id);
    }
  }
  const mergeIdFor = (m: { myPhrase?: string; naturalPhrase?: string }): string | undefined => {
    const key = mistakeDedupeKey(m);
    return key ? poolByKey.get(key) : undefined;
  };

  const primaryEntries = (review.mistakes || [])
    .map((m, index) => ({ item: m, index, mergeId: m ? mergeIdFor(m) : undefined }))
    .filter(({ item }) => item && item.unverified !== true);
  const extras = Array.isArray(review.extraMistakes) ? review.extraMistakes : [];
  const extraEntries = isQa
    ? []
    : extras
        .map((m, index) => ({ item: m, index, mergeId: m ? mergeIdFor(m) : undefined }))
        .filter(({ item }) => item && item.unverified !== true);
  const newPrimaryEntries = primaryEntries.filter((e) => !e.mergeId);
  const newExtraEntries = extraEntries.filter((e) => !e.mergeId);
  const primaryDocs: MistakeData[] = newPrimaryEntries.map(({ item }) => toDoc(item, mistakeSource));
  const extraDocs: MistakeData[] = newExtraEntries.map(({ item }) => toDoc(item, "transcript_analysis"));
  const mistakeDocs: MistakeData[] = [...primaryDocs, ...extraDocs];
  const mergedMistakeIds = Array.from(
    new Set([...primaryEntries, ...extraEntries].map((e) => e.mergeId).filter((id): id is string => Boolean(id)))
  );

  if (effects.saveMistakes) {
    try {
      // Re-running the review for the same call replaces what that run saved instead of adding duplicates.
      const removed = await deps.deleteCallMistakesForSession(userId, sessionId);
      if (removed > 0) {
        console.log(`[ReviewPipeline] Replaced ${removed} mistakes from an earlier review of this call.`);
      }
      const primaryIdByIndex = new Map<number, string>();
      const extraIdByIndex = new Map<number, string>();
      for (const e of primaryEntries) if (e.mergeId) primaryIdByIndex.set(e.index, e.mergeId);
      for (const e of extraEntries) if (e.mergeId) extraIdByIndex.set(e.index, e.mergeId);
      if (mistakeDocs.length > 0) {
        const ids = await deps.saveCallMistakes(userId, mistakeDocs);
        // Keep each mistake's id in the saved review, so 「이건 내가 한 말이 아니에요」 can remove it.
        newPrimaryEntries.forEach(({ index }, i) => {
          if (ids[i]) primaryIdByIndex.set(index, ids[i]);
        });
        newExtraEntries.forEach(({ index }, i) => {
          const id = ids[primaryDocs.length + i];
          if (id) extraIdByIndex.set(index, id);
        });
        console.log(`[ReviewPipeline] Saved ${mistakeDocs.length} new mistakes to mistakes collection.`);
      }
      if (primaryIdByIndex.size > 0) {
        review.mistakes = (review.mistakes || []).map((m, idx) =>
          primaryIdByIndex.has(idx) ? { ...m, id: primaryIdByIndex.get(idx) } : m
        );
      }
      if (extraIdByIndex.size > 0) {
        review.extraMistakes = extras.map((m, idx) =>
          extraIdByIndex.has(idx) ? { ...m, id: extraIdByIndex.get(idx) } : m
        );
      }
      review.mistakesSaved = true;
    } catch (mistakeErr) {
      review.mistakesSaved = false;
      console.error("[ReviewPipeline] Failed to save mistakes collection:", mistakeErr);
    }
  } else {
    delete review.mistakesSaved;
  }

  // PG-09: the track's recent mistake patterns become the profile's weak points for the next call. Never for QA
  // calls (they save no mistakes); a learner-written value is kept by the dep.
  let weakPointsUpdate: { field: WeakPointField; text: string } | undefined;
  const weakField = weakPointFieldForGoal(goalId);
  if (effects.saveMistakes && review.mistakesSaved !== false && weakField && deps.saveAutoWeakPoints) {
    const text = buildWeakPointLines({
      goalId,
      thisCall: review.mistakes || [],
      recent: reviewingMistakes,
    });
    if (text) {
      try {
        weakPointsUpdate = (await deps.saveAutoWeakPoints(userId, weakField, text)) ?? undefined;
      } catch (wpErr) {
        console.warn("[ReviewPipeline] Could not update the weak points:", wpErr);
      }
    }
  }

  // B-5: filter model-returned IDs against known pools regardless of QA mode
  // QZ-03: a "used correctly" claim must carry the learner's own sentence, found in this call's
  // transcript. The legacy string[] shape has no evidence, so it never promotes a mistake.
  const usedClaims = verifiedUsedCorrectly(
    parseUsedCorrectly(review.usedCorrectly),
    input.validationCorpus ?? sttFinal.transcript
  );
  const evidenceById = new Map(usedClaims.map((c) => [c.id, c.evidence]));
  // A mistake that came back as a duplicate in this call is repeated, not "used correctly", so it
  // is left out of both the saved summary and the DB update.
  const mergedSet = new Set(mergedMistakeIds);
  const usedList = keepKnownIds(
    usedClaims.map((c) => c.id),
    reviewingMistakes.map((m) => m.id)
  ).filter((id) => !mergedSet.has(id));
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
        evidence: evidenceById.get(m.id || "") || "",
      }));
      review.repeatedItems = outcomeItems(repeatedList, graduatedMistakes).map((m) => ({
        id: m.id || "",
        myPhrase: m.myPhrase || "",
        naturalPhrase: m.naturalPhrase || "",
      }));
      const usedForApply = usedList;
      const repeatedForApply = Array.from(new Set([...repeatedList, ...mergedMistakeIds]));
      if (!input.session?.b5AppliedAt && (usedForApply.length > 0 || repeatedForApply.length > 0)) {
        const updateResult = await deps.applyCallMistakeUpdates(userId, usedForApply, repeatedForApply);
        await deps.markSessionB5Applied?.(userId, sessionId, nowIso).catch((err) => {
          console.warn("[ReviewPipeline] markSessionB5Applied error:", err);
        });
        console.log(
          `[ReviewPipeline] Applied B-5 mistake updates: ${updateResult.graduatedCount} graduated, ${updateResult.promotedCount ?? 0} promoted, ${updateResult.reopenedCount} reopened.`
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
  const advanceEligible = input.advanceEligible ?? true;
  const shouldAdvance = effects.advanceLesson && canAdvanceGoal && advanceEligible;
  if (effects.advanceLesson) {
    review.lessonAdvanced = false;
  } else {
    delete review.lessonAdvanced;
  }
  // The marker is saved with the review so reopening it / retrying the save never advances a
  // short call later (App.tsx's retry paths check it).
  if (effects.advanceLesson && !advanceEligible && sourceStt !== "none") {
    review.advanceSkippedReason = "short_call";
  } else {
    delete review.advanceSkippedReason;
  }
  delete review.trackCompleted;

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
        if (advResult === "advanced" || advResult === "completed") {
          review.lessonAdvanced = true;
          // PG-01: the last lesson was finished; the review says the track is complete.
          if (advResult === "completed") review.trackCompleted = true;
          await deps
            .updateSessionReviewFields?.(userId, sessionId, {
              lessonAdvanced: true,
              ...(advResult === "completed" ? { trackCompleted: true } : {}),
            })
            .catch((err) => {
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

  return {
    review,
    mistakeDocs,
    ...(advancePending ? { advancePending } : {}),
    ...(mergedMistakeIds.length > 0 ? { mergedMistakeIds } : {}),
    ...(weakPointsUpdate ? { weakPointsUpdate } : {}),
  };
}
