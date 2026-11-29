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
