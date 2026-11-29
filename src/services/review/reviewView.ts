import type { SessionReviewData } from "../firebase/db";
import { hasLearnerSpeech } from "./speechCheck";

/** Return true when no learner speech was captured or an empty review did not advance. */
export function isEmptyReview(
  review: Partial<Pick<SessionReviewData, "lessonAdvanced" | "estimatedLevel" | "mistakes">> | undefined | null,
  sttSource?: string,
  transcript?: string
): boolean {
  if (sttSource === "none") {
    return true;
  }
  if (transcript !== undefined && !hasLearnerSpeech(transcript)) {
    return true;
  }
  if (review?.lessonAdvanced === false) {
    const trimmedLevel = review.estimatedLevel?.trim();
    const hasRealLevel = Boolean(trimmedLevel && trimmedLevel !== "-");
    const hasMistakes = Array.isArray(review.mistakes) && review.mistakes.length > 0;
    const hasSpeech = transcript !== undefined && hasLearnerSpeech(transcript);
    if (!hasRealLevel && !hasMistakes && !hasSpeech) {
      return true;
    }
  }
  return false;
}

/** Map an internal STT source key to a user-facing Korean label. */
export function sourceSttLabel(src: string | undefined): string {
  switch (src) {
    case "sttFinal":
      return "최종 받아쓰기";
    case "sttPartial_fallback":
      return "통화 중 임시 받아쓰기";
    case "liveTranscript_fallback":
      return "통화 로그";
    case "none":
      return "기록 없음";
    default:
      return "받아쓰기";
  }
}

/** Format an estimated speaking level and its visual tone without inventing a fallback level. */
export function levelBadge(
  level: string | undefined
): { text: string; tone: "good" | "mid" | "base" | "none" } {
  const trimmed = level?.trim();
  if (!trimmed || trimmed === "-") {
    return { text: "—", tone: "none" };
  }
  if (trimmed === "AL" || trimmed === "Native") {
    return { text: trimmed, tone: "good" };
  }
  if (trimmed === "IH" || trimmed === "IM2") {
    return { text: trimmed, tone: "mid" };
  }
  return { text: trimmed, tone: "base" };
}

/** Resolve outcome IDs against a pool in ID order, skipping any IDs not found. */
export function outcomeItems<T extends { id?: string }>(ids: string[], pool: T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of pool) {
    if (item.id && !byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  const result: T[] = [];
  for (const id of ids) {
    const found = byId.get(id);
    if (found) result.push(found);
  }
  return result;
}

/** Return true only when the lesson advanced for a real (non-QA) call. */
export function shouldShowLessonAdvanced(
  review: { lessonAdvanced?: boolean; qaCall?: boolean } | null | undefined
): boolean {
  return review?.lessonAdvanced === true && review?.qaCall !== true;
}

/** PG-02: shown on the review when a short call kept the same lesson. */
export const SHORT_CALL_NOTICE = "짧은 통화라 같은 과를 유지했어요";

/** Text for the 「같은 과 유지」 notice, or null (QA calls and calls that counted show nothing). */
export function shortCallNotice(
  review: { advanceSkippedReason?: string; lessonAdvanced?: boolean; qaCall?: boolean } | null | undefined
): string | null {
  if (!review || review.qaCall === true) return null;
  return review.advanceSkippedReason === "short_call" && review.lessonAdvanced !== true
    ? SHORT_CALL_NOTICE
    : null;
}

export interface ReviewSaveNotice {
  tone: "info" | "warn" | "ok";
  text: string;
  showNextSteps: boolean;
}

/** Pick the post-call save status notice and whether next-step bullets should appear. */
export function reviewSaveNotice(input: {
  qaCall?: boolean;
  mistakesSaved?: boolean;
  visibleCount: number;
}): ReviewSaveNotice {
  if (input.qaCall === true) {
    return {
      tone: "info",
      text: "QA 통화라서 실수를 복습 목록에 저장하지 않았어요. 진도와 학습 기록도 그대로예요.",
      showNextSteps: false,
    };
  }
  if (input.mistakesSaved === false) {
    return {
      tone: "warn",
      text: '실수를 앱 복습 목록에 저장하지 못했어요. 아래 "Keep에 붙여넣기용 복사"로 따로 남겨 두세요.',
      showNextSteps: true,
    };
  }
  if (input.visibleCount > 0) {
    return {
      tone: "ok",
      text: `오늘 실수 ${input.visibleCount}개는 앱 복습 목록에 자동으로 저장됐어요. 따로 옮겨 적지 않아도 돼요.`,
      showNextSteps: true,
    };
  }
  return {
    tone: "ok",
    text: "오늘은 저장할 실수가 없어요.",
    showNextSteps: true,
  };
}

/** An extra (transcript-analysis) mistake with its position in `review.extraMistakes`. */
export interface ExtraMistakeEntry {
  index: number;
  item: { id?: string; myPhrase: string; naturalPhrase: string; reason: string; sourceStt?: string };
}

/**
 * QZ-12: the 「추가로 찾은 표현」 the review screen lists: extras that were found by the supplemental pass, are
 * not unverified and were not reported yet. They are also in the quiz, so the learner must be able to see (and
 * reject) them. `hiddenIndexes` are the ones reported in this screen session.
 */
export function visibleExtraMistakes(
  review: { extraMistakes?: Array<{ myPhrase?: string; naturalPhrase?: string; hidden?: boolean; unverified?: boolean } & Record<string, any>> } | null | undefined,
  hiddenIndexes: ReadonlySet<number> = new Set()
): ExtraMistakeEntry[] {
  const list = Array.isArray(review?.extraMistakes) ? review!.extraMistakes! : [];
  const out: ExtraMistakeEntry[] = [];
  list.forEach((m, index) => {
    if (!m || m.hidden === true || m.unverified === true || hiddenIndexes.has(index)) return;
    if (!m.myPhrase || !m.naturalPhrase) return;
    out.push({ index, item: m as ExtraMistakeEntry["item"] });
  });
  return out;
}

/** Indexes of extras that are already hidden in the saved review (kept hidden when the review is reopened). */
export function hiddenExtraIndexes(review: { extraMistakes?: Array<{ hidden?: boolean }> } | null | undefined): Set<number> {
  const list = Array.isArray(review?.extraMistakes) ? review!.extraMistakes! : [];
  return new Set(list.flatMap((m, i) => (m?.hidden === true ? [i] : [])));
}

/**
 * Arguments for `hideReportedMistake` when the learner says 「내가 한 말이 아니에요」. The existing function matches
 * extras by id or phrase; index -1 keeps it from touching a primary mistake that happens to sit at the same position.
 */
export function reportTarget(
  kind: "primary" | "extra",
  index: number,
  m: { id?: string; myPhrase?: string }
): { index: number; myPhrase: string; mistakeId?: string } {
  return { index: kind === "extra" ? -1 : index, myPhrase: m.myPhrase || "", ...(m.id ? { mistakeId: m.id } : {}) };
}
