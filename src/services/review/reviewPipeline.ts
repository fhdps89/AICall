import { authFetch } from "../api/authFetch";
/**
 * B-4 Post-Call Review Pipeline
 * 
 * 1. Final Audio Transcription (기록용 받아쓰기):
 *    - Decodes the 10-second recording chunks in order and merges them into 1-minute WAV files
 *      (standalone WebM chunks cannot be byte-joined; decoders would read only the first one).
 *    - Calls gemini-3.5-transcribe VERBATIM per minute (word-for-word, no corrections) and joins the text.
 *    - Saves to sessions.sttFinal.
 *    - Fallback: If final transcribe fails, stitches sttPartial together and marks sourceStt: 'sttPartial_fallback'.
 * 
 * 2. Structured Review Report Generation:
 *    - Calls gemini-3.8-flash with [sttFinal + Live dialogue log + today lesson directive + existing mistakes].
 *    - Strict rules:
 *      * mistakes[].myPhrase: EXACT word-for-word copy from sttFinal, never altered.
 *      * keyExpressions: exactly 5 items.
 *      * usedCorrectly: {id, evidence} of reviewing mistakes correctly spoken; evidence must be found in the learner transcript.
 *      * repeatedMistakes: IDs of graduated mistakes repeated.
 * 
 * 3. Persistence:
 *    - Saves mistakes to mistakes collection (stage 1, status reviewing, source call).
 *    - Updates session document with review data and status done.
 */

import { recordUsage } from "../usage/usageService";
import {
  getSessionById,
  saveSessionReview,
  saveReviewTiming,
  saveCallMistakes,
  getUserMistakes,
  applyCallMistakeUpdates,
  getKSTTomorrow,
  SessionReviewData,
  SttFinalData,
  SttPartialItem,
  RecordingChunkMeta,
  MistakeData,
  GoalData,
  advanceGoalAfterCompletedCall,
  deleteCallMistakesForSession,
  markSessionB5Applied,
  markSessionSttUsageRecorded,
  saveSessionSttFinalDraft,
  setSessionAdvancePending,
  updateSessionReviewFields,
  saveAutoWeakPoints,
} from "../firebase/db";
import { PromptPlaceholders } from "../../data/promptCustomizer";
import type { WeakPointField } from "../../data/weakPoints";
import { buildTodayLessonSystemPrompt } from "../../data/lessonPromptBuilder";
import { mergeChunksToWav, groupChunksByMinute } from "../recording/audioMerge";
import { deleteRelayKeptChunks } from "../recording/chunkIndexedDb";
import { isQaCall, isQaMode } from "../../data/qaMode";
import {
  countUserTurns,
  mergeMinuteTranscripts,
  MinutePartial,
  resolveSessionEndMs,
  REVIEW_REQUEST_TIMEOUT_MS,
  reusableSttDraft,
  runWithConcurrency,
  transcribeStopReason,
  type TranscribeStopReason,
  shouldAdvanceLesson,
  reviewCallContext,
  TRANSCRIBE_CONCURRENCY,
} from "./reviewRules";
import { decideSttSource } from "./speechCheck";
import { createStepTimer, ReviewTiming } from "./reviewTiming";
import { persistReviewOutcome } from "./persistReview";
import { buildUserCorpus } from "../lecture/lectureSource";

// PG-02: the rule itself is a pure function (reviewRules.ts, testable without Firebase).
export { shouldAdvanceLesson } from "./reviewRules";
import {
  createChunkDownloadTracker,
  failureReasonForStatus,
  formatChunkDownloadWarning,
  planChunkSources,
  shouldUseDownloadedChunks,
} from "./chunkSource";

/** Most existing mistakes listed for the model per group (newest first). */
const MAX_LISTED_MISTAKES = 150;

function slimMistake(m: MistakeData) {
  return { id: m.id, myPhrase: m.myPhrase, naturalPhrase: m.naturalPhrase, reason: m.reason };
}

/** A recording chunk with its recording index (the minute is Math.floor(index / 6)). */
type IndexedChunk = { index: number; blob: Blob };

export interface RunReviewParams {
  userId: string;
  sessionId: string;
  goal: GoalData;
  lessonIndex: number;
  canAdvanceGoal?: boolean;
  placeholders: PromptPlaceholders;
  audioBlobs?: Blob[];
  localChunks?: Array<{ index: number; blob: Blob }>;
  liveTranscript?: Array<{ role: "user" | "model"; text: string; timestamp?: number }>;
  onProgress?: (step: string) => void;
}

export interface ReviewPipelineResult {
  review: SessionReviewData;
  sttFinal: SttFinalData;
  mistakes: MistakeData[];
  timing?: ReviewTiming;
  /** PG-09: the weak points written to the profile by this review (absent for QA calls or when the learner has their own text). */
  weakPointsUpdate?: { field: WeakPointField; text: string };
}

/**
 * Helper to convert Blob to base64 string
 */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = reader.result as string;
      const base64 = dataUrl.split(",")[1] || "";
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * The review is saved: the device copies of chunks that only the server relay held (kept so the
 * review could still read them after a server restart) are no longer needed (CL-03, X-09).
 */
function releaseRelayKeptChunks(sessionId: string): void {
  deleteRelayKeptChunks(sessionId).catch((err) => {
    console.warn("[ReviewPipeline] Could not clean up kept recording chunks:", err);
  });
}

export async function runPostCallReview(params: RunReviewParams): Promise<ReviewPipelineResult> {
  const {
    userId,
    sessionId,
    goal,
    lessonIndex,
    placeholders,
    audioBlobs = [],
    localChunks = [],
    liveTranscript = [],
    onProgress,
  } = params;

  const timer = createStepTimer();
  const startedAt = new Date().toISOString();
  let minutes = 0;
  let transcribeRequests = 0;
  let outcome: ReviewTiming["outcome"] = "failed";
  let knownSourceStt: SttFinalData["sourceStt"] | undefined;
  let pendingResult: ReviewPipelineResult | undefined;

  try {
    onProgress?.("1/3 녹음 조각 병합 및 최종 받아쓰기 진행 중...");

    let sttFinalText = "";
    let sourceStt: "sttFinal" | "sttPartial_fallback" | "liveTranscript_fallback" | "none" = "none";
    let finalTextCandidate = "";
    let finalSourceCandidate: "sttFinal" | "sttPartial_fallback" = "sttFinal";

    // QZ-08: an earlier try of this call's review already ran the whole final transcription and
    // saved it right away. Reuse it: no chunk download, no transcription request.
    // QZ-16: the session document is read once here and reused by every step below (it used to be read up to
    // five times per run). The call is over, so its transcript, chunk list and partials no longer change.
    const sessionSnap = await getSessionById(userId, sessionId).catch(() => null);
    const draftText = reusableSttDraft(sessionSnap?.sttFinal);
    if (draftText) {
      sttFinalText = draftText;
      sourceStt = "sttFinal";
      knownSourceStt = sourceStt;
      console.log(`[ReviewPipeline] Reusing saved final transcript (${sttFinalText.length} chars); skipping transcription`);
    }

    // Step 1: Obtain recording chunks, each with its own index (a missing chunk must not shift the
    // minutes after it; QZ-07)
    let chunks: IndexedChunk[] = [];
    if (!draftText) {
      timer.start("collectChunks");
      try {
        // In-memory blobs of the call just ended: position = recording order.
        chunks = audioBlobs
          .map((blob, index) => ({ index, blob }))
          .filter((c) => c.blob && c.blob.size > 0);

        if (chunks.length === 0) {
          const validLocal = localChunks.filter((c) => c && c.blob && c.blob.size > 0);
          const localMap = new Map<number, Blob>(validLocal.map((c) => [c.index, c.blob]));
          const remoteChunks: RecordingChunkMeta[] | undefined = sessionSnap?.recordingChunks;

          const sources = planChunkSources(remoteChunks, Array.from(localMap.keys()));
          if (sources.length > 0) {
            const tracker = createChunkDownloadTracker(sources.length);
            const downloaded: IndexedChunk[] = [];

            for (const item of sources) {
              if (tracker.shouldStop()) break;
              if (item.kind === "local") {
                const localBlob = localMap.get(item.index);
                if (localBlob && localBlob.size > 0) {
                  downloaded.push({ index: item.index, blob: localBlob });
                  tracker.success();
                } else {
                  tracker.skip("not_uploaded");
                }
                continue;
              }
              if (item.kind === "skip") {
                tracker.skip(item.reason);
                continue;
              }
              try {
                const res = await authFetch(item.url);
                if (res.ok) {
                  const b = await res.blob();
                  if (b.size > 0) {
                    downloaded.push({ index: item.index, blob: b });
                    tracker.success();
                  } else {
                    tracker.failure("http_error");
                  }
                } else {
                  tracker.failure(failureReasonForStatus(res.status));
                }
              } catch {
                tracker.failure("network");
              }
            }

            const summary = tracker.finish();
            const warning = formatChunkDownloadWarning(summary);
            if (warning) {
              console.warn(warning);
            }
            chunks = shouldUseDownloadedChunks(summary) ? downloaded : [];
          }
        }
      } finally {
        timer.end("collectChunks");
      }
    }

    // Step 2: Final Transcription (VERBATIM) via /api/gemini/transcribe-final, one minute at a time
    if (chunks.length > 0) {
      timer.start("transcribe");
      try {
        // Minute i = chunks with Math.floor(index / 6) === i; a minute with no chunk is null.
        const slots = groupChunksByMinute(chunks);
        const presentMinutes = slots.filter((g) => g !== null).length;
        minutes = presentMinutes;

        const transcribeBlob = async (audio: Blob): Promise<string> => {
          if (audio.size <= 1000) return "";
          transcribeRequests += 1;
          const base64 = await blobToBase64(audio);
          const res = await authFetch("/api/gemini/transcribe-final", {
            method: "POST",
            body: JSON.stringify({ audioBase64: base64, mimeType: (audio.type || "audio/webm").split(";")[0] }),
          });
          const data = await res.json();
          if (!data.ok || typeof data.transcript !== "string") {
            // `code` (NO_SERVER_KEY ...) lets the loop below stop instead of retrying (QZ-17).
            throw Object.assign(new Error(`transcribe-final ${res.status}`), { code: data?.code, status: res.status });
          }
          return data.transcript.trim();
        };

        const transcribeMinute = async (group: IndexedChunk[]): Promise<string> => {
          const blobs = group.map((c) => c.blob);
          const merged = await mergeChunksToWav(blobs);
          if (merged && merged.decodedChunks === blobs.length) return transcribeBlob(merged.wav);
          // Some chunk could not be decoded (or there is no decoder): never glue WebM bytes together
          // (a decoder would read only the first chunk); send each standalone chunk on its own (QZ-07).
          const parts: string[] = [];
          for (const blob of blobs) {
            const t = await transcribeBlob(blob);
            if (t) parts.push(t);
          }
          return parts.join(" ");
        };

        let completedMinutes = 0;
        // QZ-17: set by the first request that fails because the user's request limit is used up or the server has
        // no key. Retrying, or sending the next minutes, only burns more of the limit the review request needs.
        let stopReason: TranscribeStopReason | null = null;
        // One entry per minute: text ("" = silence), or null when the request failed twice or the
        // minute has no chunk at all (both are filled from the same minute's in-call backup).
        // Two minutes at a time (QZ-08); results keep the minute order.
        const minuteTexts: Array<string | null> = await runWithConcurrency(
          slots,
          TRANSCRIBE_CONCURRENCY,
          async (group, i): Promise<string | null> => {
            if (!group) return null;
            if (stopReason) {
              completedMinutes += 1;
              return null;
            }
            let text: string | null = null;
            // One retry: a single dropped request must not cost the whole verbatim transcript.
            for (let attempt = 0; attempt < 2 && text === null && !stopReason; attempt++) {
              try {
                text = await transcribeMinute(group);
              } catch (minuteErr) {
                console.warn(`[ReviewPipeline] Final transcribe for minute ${i + 1} failed (try ${attempt + 1}):`, minuteErr);
                const why = transcribeStopReason(minuteErr);
                if (why) {
                  stopReason = why;
                  console.warn(`[ReviewPipeline] Transcription stopped (${why}); the rest is filled from the in-call transcript`);
                }
              }
            }
            completedMinutes += 1;
            onProgress?.(`1/3 받아쓰는 중 (${completedMinutes}/${presentMinutes}분)...`);
            return text;
          }
        );

        let partials: MinutePartial[] = [];
        if (minuteTexts.some((t) => t === null)) {
          partials = sessionSnap?.sttPartial || [];
        }
        const mergedStt = mergeMinuteTranscripts(minuteTexts, partials);
        if (mergedStt.missingMinutes.length > 0) {
          console.warn(`[ReviewPipeline] ${mergedStt.missingMinutes.length}/${slots.length} minutes could not be transcribed`);
        }
        if (mergedStt.text) {
          // B-10 usage: verbatim transcription minutes (from session start/end), once per session: a retried
          // review (QZ-16) finds `sttUsageRecordedAt` and adds nothing.
          if (!sessionSnap?.sttUsageRecordedAt) {
            const end = sessionSnap?.endedAt || sessionSnap?.lastChunkAt;
            const mins =
              sessionSnap?.startedAt && end ? Math.max(0, (Date.parse(end) - Date.parse(sessionSnap.startedAt)) / 60000) : 0;
            if (mins > 0) {
              void Promise.resolve(recordUsage(userId, { sttMinutes: mins, sttEngine: "gemini" }))
                .then(() => markSessionSttUsageRecorded(userId, sessionId))
                .catch(() => {});
            }
          }

          finalTextCandidate = mergedStt.text;
          finalSourceCandidate = mergedStt.source;
          const decidedFinal = decideSttSource({
            finalText: finalTextCandidate,
            finalSource: finalSourceCandidate,
          });
          if (decidedFinal.source !== "none") {
            sttFinalText = decidedFinal.text;
            sourceStt = decidedFinal.source;
            knownSourceStt = sourceStt;
            console.log(`[ReviewPipeline] Final transcribe done (${slots.length} min, ${sttFinalText.length} chars, source=${sourceStt})`);
            // QZ-08: keep the finished transcript right away, so a failed review request does not
            // cost the transcription again. Only a complete final pass is kept (no fallback minute).
            if (sourceStt === "sttFinal" && mergedStt.missingMinutes.length === 0) {
              // Awaited so a quick 「다시 만들기」 after a failed review request finds the draft (no re-transcription).
              await saveSessionSttFinalDraft(userId, sessionId, {
                transcript: sttFinalText,
                sourceStt: "sttFinal",
                createdAt: new Date().toISOString(),
                engine: "gemini-3.5-transcribe",
                mode: "VERBATIM",
              }).catch((draftErr) => {
                console.warn("[ReviewPipeline] Could not save the transcript draft:", draftErr);
              });
            }
          } else {
            console.log(`[ReviewPipeline] Final transcribe had no meaningful learner speech (${mergedStt.text.length} chars); trying fallback`);
          }
        }
      } finally {
        timer.end("transcribe");
      }
    }

    // Fallback 1 & 2: only time if fallback path actually runs
    if (!sttFinalText) {
      timer.start("fallback");
      try {
        const fallbackPartials: SttPartialItem[] =
          sessionSnap?.sttPartial && sessionSnap.sttPartial.length > 0 ? sessionSnap.sttPartial : [];

        const decided = decideSttSource({
          finalText: finalTextCandidate,
          finalSource: finalSourceCandidate,
          partials: fallbackPartials,
          liveTranscript,
        });
        sttFinalText = decided.text;
        sourceStt = decided.source;
        if (sourceStt === "sttPartial_fallback") {
          console.log(`[ReviewPipeline] Using sttPartial fallback (${fallbackPartials.length} segments)`);
        } else if (sourceStt === "liveTranscript_fallback") {
          console.log("[ReviewPipeline] Using liveTranscript fallback");
        }
        knownSourceStt = sourceStt;
      } finally {
        timer.end("fallback");
      }
    }

    // Nothing the learner said was captured (hung up right away, or the mic was silent). There
    // is nothing to review: do not ask the model to invent mistakes, and do not count the lesson
    // as done (the next call offers the same lesson again).
    if (sourceStt === "none") {
      const emptyReview: SessionReviewData = {
        overallEvaluation:
          "이번 통화에서는 내가 말한 내용이 기록되지 않았어요. 그래서 진도는 그대로 두었어요. 마이크를 확인하고 같은 과로 다시 걸어 주세요.",
        estimatedLevel: "-",
        mistakes: [],
        keyExpressions: [],
        usedCorrectly: [],
        repeatedMistakes: [],
        keepSyncText: "",
        generatedAt: new Date().toISOString(),
        mistakesSaved: true,
        lessonAdvanced: false,
      };
      const emptyStt: SttFinalData = {
        transcript: "",
        sourceStt: "none",
        createdAt: new Date().toISOString(),
        engine: "gemini-3.5-transcribe",
        mode: "VERBATIM",
      };
      timer.start("save");
      try {
        await saveSessionReview(userId, sessionId, emptyReview, emptyStt);
        releaseRelayKeptChunks(sessionId);
      } catch (saveErr) {
        emptyReview.reviewSaved = false;
        console.error("[ReviewPipeline] Failed to save empty review:", saveErr);
      } finally {
        timer.end("save");
      }
      outcome = "empty";
      pendingResult = { review: emptyReview, sttFinal: emptyStt, mistakes: [] };
      return pendingResult;
    }

    onProgress?.("2/3 AI 튜터 복기 리포트 생성 중...");

    // Step 3: Fetch existing mistakes for usedCorrectly / repeatedMistakes detection
    let reviewingMistakes: MistakeData[] = [];
    let graduatedMistakes: MistakeData[] = [];

    try {
      const existing = await getUserMistakes(userId);
      // B-6 requirement 5: Include both reviewing and deferred so deferred mistakes can also graduate quickly
      // Mistakes from an earlier run of this same call's review are not "existing" ones: they are
      // replaced below, so they must not be graded as used correctly / repeated.
      const others = existing.filter((m) => m.sessionId !== sessionId);
      const newestFirst = (a: MistakeData, b: MistakeData) => (b.createdAt || "").localeCompare(a.createdAt || "");
      reviewingMistakes = others.filter((m) => m.status === "reviewing" || m.status === "deferred").sort(newestFirst).slice(0, MAX_LISTED_MISTAKES);
      graduatedMistakes = others.filter((m) => m.status === "graduated").sort(newestFirst).slice(0, MAX_LISTED_MISTAKES);
    } catch (err) {
      console.warn("[ReviewPipeline] Could not load user mistakes:", err);
    }

    // Step 4 & 5: Build today lesson directive prompt and call /api/review
    let currentLessonTitle = "";
    let review!: SessionReviewData;
    const sess = sessionSnap;
    const qaNow = sess?.source === "qa" || isQaMode();
    const startMs = sess?.startedAt ? Date.parse(sess.startedAt) : Number.NaN;
    const endMs = resolveSessionEndMs(sess);
    const callDurationSec =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
        ? Math.round((endMs - startMs) / 1000)
        : undefined;

    // The learner's turns, from the live log passed in or the one saved on the session.
    const userTurnCount = Math.max(countUserTurns(liveTranscript), countUserTurns(sess?.liveTranscript));

    timer.start("review");
    try {
      const todayLessonPrompt = buildTodayLessonSystemPrompt(goal, lessonIndex, placeholders, []);
      currentLessonTitle = goal.lessons.find((l) => l.index === lessonIndex)?.title || `${lessonIndex}과`;

      // QZ-08: the supplemental pass (up to 90 s more, in the same request) is left to the lecture
      // sync (it runs for any reviewed session whose extraMistakes are still unset), and the wait is
      // bounded so the spinner cannot hang.
      let reviewResponse: Response;
      try {
        reviewResponse = await authFetch("/api/review", {
        method: "POST",
        signal: AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          skipSupplement: true,
          trackId: goal.id,
          goalId: goal.id,
          lessonNum: lessonIndex,
          lessonTitle: currentLessonTitle,
          sttFinal: sttFinalText,
          sourceStt,
          sttPartial: sess?.sttPartial,
          liveTranscript,
          todayLessonPrompt,
          callDurationSec,
          qa: qaNow,
          // Only what the prompt uses, and a bounded number, so the request does not grow with
          // every call the user has ever made.
          reviewingMistakes: reviewingMistakes.map(slimMistake),
          graduatedMistakes: graduatedMistakes.map(slimMistake),
          // X-10: what the tutor corrected during the call, and which due mistakes were put into its prompt.
          ...reviewCallContext(sess),
        }),
        });
      } catch (reqErr: any) {
        if (reqErr?.name === "TimeoutError" || reqErr?.name === "AbortError") {
          throw new Error("복기 리포트를 만드는 데 시간이 너무 오래 걸렸어요. 잠시 뒤 다시 만들어 주세요.");
        }
        throw reqErr;
      }

      const reviewJson = await reviewResponse.json().catch(() => ({} as any));
      if (!reviewJson.ok || !reviewJson.review) {
        throw new Error(reviewJson.error || "복기 리포트 생성에 실패했습니다.");
      }

      review = reviewJson.review;
      // The supplemental pass was not run here (skipSupplement): leave extras and their status
      // unset (also when an older server still answers "skipped"), so the lecture sync runs it.
      delete review.extraMistakesStatus;
      delete review.extraMistakesError;
      review.extraMistakes = undefined;
      if (reviewJson.usage) {
        recordUsage(userId, {
          textInputTokens: reviewJson.usage.inputTokens || 0,
          textOutputTokens: reviewJson.usage.outputTokens || 0,
        });
      }
    } finally {
      timer.end("review");
    }

    onProgress?.("3/3 복기 결과 및 실수 보관함 저장 중...");

    const isQa = isQaCall(sess, isQaMode());
    let mistakeDocs: MistakeData[] = [];
    let weakPointsUpdate: { field: WeakPointField; text: string } | undefined;
    let sttFinalData!: SttFinalData;
    timer.start("save");
    try {
      const tomorrow = getKSTTomorrow();
      const nowIso = new Date().toISOString();
      sttFinalData = {
        transcript: sttFinalText,
        sourceStt,
        createdAt: nowIso,
        engine: "gemini-3.5-transcribe",
        mode: "VERBATIM",
      };
      const persisted = await persistReviewOutcome(
        {
          deleteCallMistakesForSession,
          saveCallMistakes,
          applyCallMistakeUpdates,
          saveSessionReview,
          advanceGoalAfterCompletedCall,
          markSessionB5Applied,
          setSessionAdvancePending,
          updateSessionReviewFields,
          saveAutoWeakPoints,
        },
        {
          userId,
          sessionId,
          goalId: goal.id,
          lessonIndex,
          lessonTitle: currentLessonTitle,
          review,
          sttFinal: sttFinalData,
          sourceStt,
          // Same corpus the server checked usedCorrectly evidence against (QZ-03).
          validationCorpus: buildUserCorpus({
            sttFinal: { transcript: sttFinalText },
            sttPartial: sess?.sttPartial,
            liveTranscript,
          }),
          isQa,
          canAdvanceGoal: params.canAdvanceGoal ?? true,
          // PG-02: a short call (< 180 s and < 4 learner turns) keeps the same lesson.
          advanceEligible: shouldAdvanceLesson({ sourceStt, callDurationSec, userTurnCount }),
          session: sess ? { b5AppliedAt: sess.b5AppliedAt, advancePending: sess.advancePending } : undefined,
          tomorrow,
          nowIso,
          reviewingMistakes,
          graduatedMistakes,
        }
      );
      review = persisted.review;
      mistakeDocs = persisted.mistakeDocs;
      weakPointsUpdate = persisted.weakPointsUpdate;
      if (review.reviewSaved !== false) releaseRelayKeptChunks(sessionId);
    } finally {
      timer.end("save");
    }

    outcome = "ok";
    pendingResult = {
      review,
      sttFinal: sttFinalData,
      mistakes: mistakeDocs,
      ...(weakPointsUpdate ? { weakPointsUpdate } : {}),
    };
    return pendingResult;
  } finally {
    const { steps, totalMs } = timer.snapshot();
    const timing: ReviewTiming = {
      startedAt,
      totalMs,
      steps,
      minutes,
      transcribeRequests,
      outcome,
      ...(knownSourceStt !== undefined ? { sourceStt: knownSourceStt } : {}),
    };
    if (pendingResult) {
      pendingResult.timing = timing;
    }
    // Do not await: an offline updateDoc may hang, delaying the review result/error UI.
    void saveReviewTiming(userId, sessionId, timing).catch((timingErr) => {
      console.warn("[ReviewPipeline] Failed to save review timing:", timingErr);
    });
  }
}
