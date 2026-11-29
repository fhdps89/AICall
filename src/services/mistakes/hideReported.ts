import type { SessionReviewData } from "../firebase/db";

/**
 * Field patch that marks a reported mistake `hidden` in a session's saved review, or null when nothing in
 * the review matches (QZ-18). Pure so the delete and this patch can go out in one batch.
 */
export function hideMistakeReviewPatch(
  review: SessionReviewData | undefined,
  index: number,
  myPhrase: string,
  mistakeId?: string
): Record<string, unknown> | null {
  if (!review) return null;
  const patch: Record<string, unknown> = {};
  if (review.mistakes?.[index]) {
    const target = review.mistakes[index];
    const matchesTarget =
      (mistakeId && target.id === mistakeId) || target.myPhrase === myPhrase || !myPhrase;
    if (matchesTarget) {
      patch["review.mistakes"] = review.mistakes.map((m, i) => (i === index ? { ...m, hidden: true } : m));
    }
  }
  if (Array.isArray(review.extraMistakes)) {
    let extraChanged = false;
    const nextExtras = review.extraMistakes.map((m) => {
      const matchById = Boolean(mistakeId && m.id && m.id === mistakeId);
      const matchByPhrase = Boolean(myPhrase && m.myPhrase === myPhrase);
      if (matchById || matchByPhrase) {
        extraChanged = true;
        return { ...m, hidden: true };
      }
      return m;
    });
    if (extraChanged) patch["review.extraMistakes"] = nextExtras;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}
