/**
 * Completing a lecture promotes its review mistakes one step (NEW-05). That must happen at most
 * once per lecture, even when 「강의 완료」 is tapped twice or the work dies half way.
 *
 * So the lecture is claimed first: `claimListened` atomically writes `listenedAt` and says
 * whether this call was the one that wrote it. Only the claiming call promotes mistakes. A
 * failure after the claim can leave a mistake un-promoted, but never promoted twice.
 */
export interface LectureCompleteDeps {
  /** Atomically set listenedAt. Resolves true only for the caller that set it; false when it was already set. */
  claimListened(uid: string, date: string): Promise<boolean>;
  advanceMistake(uid: string, mistakeId: string): Promise<unknown>;
}

export interface LectureCompleteInput {
  date: string;
  listenedAt?: string | null;
  reviewMistakeIds?: string[];
}

export async function completeLectureWith(
  deps: LectureCompleteDeps,
  uid: string,
  lecture: LectureCompleteInput
): Promise<number> {
  if (lecture.listenedAt) return 0;
  const claimed = await deps.claimListened(uid, lecture.date);
  if (!claimed) return 0;
  let advanced = 0;
  for (const id of new Set(lecture.reviewMistakeIds || [])) {
    try {
      await deps.advanceMistake(uid, id);
      advanced++;
    } catch (err) {
      console.warn("[Lecture] advance failed", id, err);
    }
  }
  return advanced;
}

/** One `delivered` item of the /api/feed/sync response (the server's record of a lecture the box sent to Telegram). */
export interface DeliveredLecture {
  date: string;
  createdAt: string;
  reviewMistakeIds: string[];
}

/** Keep only well-formed items (the response is data from the network); at most 7 of them. */
export function sanitizeDelivered(raw: unknown): DeliveredLecture[] {
  if (!Array.isArray(raw)) return [];
  const out: DeliveredLecture[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { date, createdAt, reviewMistakeIds } = item as Record<string, unknown>;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (typeof createdAt !== "string" || !createdAt) continue;
    out.push({
      date,
      createdAt,
      reviewMistakeIds: Array.isArray(reviewMistakeIds)
        ? reviewMistakeIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
    });
    if (out.length >= 7) break;
  }
  return out;
}

/** The app's lecture document, as far as the delivered rule needs it. */
export interface DeliveredAppLecture extends LectureCompleteInput {
  status?: string;
  createdAt?: string;
}

export interface DeliveredApplyDeps {
  getLecture(uid: string, date: string): Promise<DeliveredAppLecture | null>;
  /** completeLecture: claims `listenedAt` in a transaction and promotes the review mistakes once. */
  complete(uid: string, lecture: DeliveredAppLecture): Promise<number>;
  isQa(): boolean;
}

export type DeliveredSkipReason = "qa" | "no_app_lecture" | "not_ready" | "version_mismatch" | "already_listened" | "error";

export interface DeliveredApplyResult {
  /**
   * Lectures handed to completeLecture. Its transaction decides the claim: when a parallel call (lecture modal,
   * another sync) claimed listenedAt first, the date is still listed here but promotes 0, so `promoted` is exact.
   */
  completed: string[];
  /** Review mistakes promoted by those claims. */
  promoted: number;
  skipped: Array<{ date: string; reason: DeliveredSkipReason }>;
}

/**
 * X-07: a lecture the box delivered to Telegram counts as heard. For each delivered item, `completeLecture` runs
 * (its transaction claims `listenedAt`, so it promotes at most once) only when the app's own lecture document
 * exists, is ready, is the same version (`createdAt`), and has no `listenedAt`. Everything else is skipped: without
 * that document there is no claim to make the promotion idempotent, and another version has other review items, so
 * the server's ids are never applied on their own. A skipped item is tried again on the next sync while the server
 * still lists it. QA mode never promotes.
 */
export async function applyDeliveredWith(
  deps: DeliveredApplyDeps,
  uid: string,
  delivered: unknown
): Promise<DeliveredApplyResult> {
  const result: DeliveredApplyResult = { completed: [], promoted: 0, skipped: [] };
  const items = sanitizeDelivered(delivered);
  if (deps.isQa()) {
    for (const it of items) result.skipped.push({ date: it.date, reason: "qa" });
    return result;
  }
  for (const it of items) {
    try {
      const lecture = await deps.getLecture(uid, it.date);
      if (!lecture) result.skipped.push({ date: it.date, reason: "no_app_lecture" });
      else if (lecture.listenedAt) result.skipped.push({ date: it.date, reason: "already_listened" });
      else if (lecture.status !== "ready") result.skipped.push({ date: it.date, reason: "not_ready" });
      else if (lecture.createdAt !== it.createdAt) result.skipped.push({ date: it.date, reason: "version_mismatch" });
      else {
        const n = await deps.complete(uid, lecture);
        result.completed.push(it.date);
        result.promoted += n;
      }
    } catch (err) {
      console.warn("[Lecture] delivered apply failed", it.date, err);
      result.skipped.push({ date: it.date, reason: "error" });
    }
  }
  return result;
}
