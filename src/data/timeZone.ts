/**
 * The one place that turns a moment into a calendar day for the learner's weekday routine, the "today's track"
 * override and the coach's "today" (PG-10). The zone is the profile's `timeZone` (IANA name); missing or
 * unusable = Asia/Seoul, which gives exactly the old KST-fixed result.
 *
 * Not used for day keys that are shared with the server (lecture / feed dates, mistake review dates, usage
 * days): those stay KST on purpose, the server generates them on the KST day.
 */

export const DEFAULT_TIME_ZONE = "Asia/Seoul";

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    formatterCache.set(timeZone, f);
  }
  return f;
}

/** A usable IANA zone name, or the default. */
export function normalizeTimeZone(timeZone: string | null | undefined): string {
  const tz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (!tz) return DEFAULT_TIME_ZONE;
  try {
    formatterFor(tz);
    return tz;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** `YYYY-MM-DD` of `nowMs` in `timeZone`. */
export function zonedDateKey(nowMs: number, timeZone?: string | null): string {
  const parts = formatterFor(normalizeTimeZone(timeZone)).formatToParts(new Date(nowMs));
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/** 0 = Sunday … 6 = Saturday of `nowMs` in `timeZone`. */
export function zonedWeekdayIndex(nowMs: number, timeZone?: string | null): number {
  const [y, m, d] = zonedDateKey(nowMs, timeZone).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The device's own zone, for offering it in settings. */
export function deviceTimeZone(): string {
  try {
    return normalizeTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}
