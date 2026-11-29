/**
 * Old lecture backups under feeds/{id}/days/{date} (+ audio/0..7) are never read after a week, but nothing removed
 * them (LG-15). firestore.rules let only the feed's owner delete them (`days/{date}` and `audio/{n}` delete rules),
 * and the server has no login of its own, so the cleanup runs inside /api/feed/sync with the caller's ID token.
 * Rules give no list access, so the dates to remove are computed, not discovered: each pass covers a fixed window
 * of dates just past the keep limit. Deleting a document that does not exist is not an error.
 */
import { addDaysKst } from '../src/services/lecture/lecturePick.ts';
import { firestoreCommitUrl, firestoreDocName } from './userKey.ts';
import { feedDocId } from './feedStore.ts';

/** Days of lecture backups that stay (today and the 7 days before it). */
export const FEED_DAYS_KEEP = 7;
/** How many dates past the keep limit one pass removes. */
export const FEED_PRUNE_WINDOW_DAYS = 7;
const AUDIO_SLOTS = 8;
const PRUNE_TIMEOUT_MS = 5000;

/** Dates D-(keep+1) … D-(keep+window), newest first. */
export function staleFeedDates(today: string, keep = FEED_DAYS_KEEP, window = FEED_PRUNE_WINDOW_DAYS): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return [];
  const out: string[] = [];
  for (let i = keep + 1; i <= keep + window; i++) out.push(addDaysKst(today, -i));
  return out;
}

/** Document names to delete for one date: audio chunks first, then the day document. */
export function staleDayDocNames(docNameOf: (path: string) => string | null, secret: string, date: string): string[] {
  const base = `feeds/${feedDocId(secret)}/days/${date}`;
  const paths = [...Array.from({ length: AUDIO_SLOTS }, (_, n) => `${base}/audio/${n}`), base];
  return paths.map(docNameOf).filter((n): n is string => Boolean(n));
}

const lastPruneDay = new Map<string, string>();
/** `${secret}|${today}` passes running now, so two syncs at once do not both send the deletes. */
const pruneInFlight = new Set<string>();

/** At most one pass per feed per KST day (a failed pass does not count, so the next sync retries). */
export function shouldPruneFeedDays(secret: string, today: string): boolean {
  return lastPruneDay.get(secret) !== today;
}

export interface PruneDeps {
  commitUrl?: () => string | null;
  docName?: (path: string) => string | null;
  fetchImpl?: typeof fetch;
}

/**
 * Delete the stale days of one feed with the owner's ID token, one commit per date (9 writes). Never throws.
 * Returns the number of dates removed; stops at the first rejected commit (e.g. an expired token).
 */
export async function pruneOldFeedDays(
  idToken: string,
  secret: string,
  today: string,
  deps: PruneDeps = {}
): Promise<number> {
  if (!idToken || !shouldPruneFeedDays(secret, today)) return 0;
  const url = (deps.commitUrl || firestoreCommitUrl)();
  const docName = deps.docName || firestoreDocName;
  const doFetch = deps.fetchImpl || fetch;
  if (!url) return 0;
  const flightKey = `${secret}|${today}`;
  if (pruneInFlight.has(flightKey)) return 0;
  pruneInFlight.add(flightKey);
  let removed = 0;
  try {
    for (const date of staleFeedDates(today)) {
      const names = staleDayDocNames(docName, secret, date);
      if (names.length === 0) continue;
      const res = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: names.map((name) => ({ delete: name })) }),
        signal: AbortSignal.timeout(PRUNE_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.warn('[feed] old days cleanup stopped:', res.status);
        return removed;
      }
      removed++;
    }
    lastPruneDay.set(secret, today);
  } catch (err: any) {
    console.warn('[feed] old days cleanup failed:', String(err?.name || 'Error'));
  } finally {
    pruneInFlight.delete(flightKey);
  }
  return removed;
}
