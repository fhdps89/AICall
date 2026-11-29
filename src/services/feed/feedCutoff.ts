const KST_OFFSET_MS = 9 * 3600 * 1000;
export const FEED_DELIVERY_CUTOFF_MIN_KST = 7 * 60 + 30;

/**
 * Returns true when KST wall-clock time is at or after 07:30 on the current KST day.
 * Mirrors the server delivery cutoff so post-review feed syncs do not trigger
 * force-regeneration after the morning delivery window.
 */
export function isAfterFeedDeliveryCutoffKst(now: Date | number = Date.now()): boolean {
  const ms = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(ms)) return false;
  const kst = new Date(ms + KST_OFFSET_MS);
  const minOfDay = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  return minOfDay >= FEED_DELIVERY_CUTOFF_MIN_KST;
}
