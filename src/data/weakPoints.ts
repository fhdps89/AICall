import { mistakeDedupeKey } from "../services/mistakes/mistakeTransition";

/** The tutor-prompt placeholders that carry "Recent weak points", one per track (PG-09). */
export type WeakPointField = "opic" | "philly" | "travel";

export const WEAK_POINT_LINES = 3;
const MAX_LINE_CHARS = 140;

/** The weak-points field of a track; null for tracks whose prompt has no such placeholder (Bluey). */
export function weakPointFieldForGoal(goalId: string | undefined): WeakPointField | null {
  return goalId === "opic" || goalId === "philly" || goalId === "travel" ? goalId : null;
}

/** Empty, or the placeholder text the settings screen shows for "nothing yet". */
export function isBlankWeakPoints(value: string | undefined | null): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v === "" || v === "none yet";
}

/**
 * What goes into the tutor prompt: the learner's own text when they wrote any (it always wins), else the lines the
 * app wrote from the reviews, else "" (the caller falls back to "none yet").
 */
export function effectiveWeakPoints(manual: string | undefined, auto: string | undefined): string {
  if (!isBlankWeakPoints(manual)) return (manual as string).trim();
  return isBlankWeakPoints(auto) ? "" : (auto as string).trim();
}

/**
 * The settings screen shows the effective text. If the learner saves without touching an auto-written text, it
 * must not turn into a manual value (which would stop the next reviews from updating it).
 */
export function manualWeakPointsToSave(
  edited: string,
  previousManual: string | undefined,
  auto: string | undefined
): string {
  if (!isBlankWeakPoints(auto) && edited.trim() === (auto as string).trim() && isBlankWeakPoints(previousManual)) {
    return previousManual ?? "";
  }
  return edited;
}

interface PhraseLike {
  myPhrase?: string;
  naturalPhrase?: string;
  reason?: string;
  goalId?: string;
  source?: string;
  status?: string;
  createdAt?: string;
  unverified?: boolean;
  hidden?: boolean;
}

function lineOf(m: PhraseLike): string {
  const mine = (m.myPhrase || "").replace(/\s+/g, " ").trim();
  const natural = (m.naturalPhrase || "").replace(/\s+/g, " ").trim();
  const reason = (m.reason || "").replace(/\s+/g, " ").trim();
  const base = `"${mine}" -> "${natural}"`;
  const full = reason ? `${base} (${reason})` : base;
  return full.length > MAX_LINE_CHARS ? `${full.slice(0, MAX_LINE_CHARS - 1).trim()}…` : full;
}

/**
 * "Recent weak points" for one track: up to 3 lines, newest first. This call's confirmed mistakes come first, then
 * the learner's recent still-reviewing mistakes of the same track. QA mistakes and ones the learner reported are left out.
 */
export function buildWeakPointLines(input: {
  goalId: string;
  thisCall: PhraseLike[];
  recent: PhraseLike[];
}): string {
  const newestFirst = (a: PhraseLike, b: PhraseLike) => (b.createdAt || "").localeCompare(a.createdAt || "");
  const fresh = input.thisCall.filter((m) => m && m.unverified !== true && m.hidden !== true);
  const older = input.recent
    .filter(
      (m) =>
        m &&
        m.goalId === input.goalId &&
        m.source !== "qa" &&
        (m.status === "reviewing" || m.status === "deferred" || m.status === undefined)
    )
    .sort(newestFirst);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const m of [...fresh, ...older]) {
    const key = mistakeDedupeKey(m);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    lines.push(lineOf(m));
    if (lines.length >= WEAK_POINT_LINES) break;
  }
  return lines.join("\n");
}

export const COACH_WEAK_POINTS_IN_PROMPT = 3;

/**
 * PG-09: the top coach-memory weak points (things the learner told the coach, e.g. "articles") are added to the
 * track's "Recent weak points" for the call. The learner's/auto text stays first; items already contained in it are
 * skipped. Tracks without such a placeholder (Bluey) are returned unchanged.
 */
export function withCoachWeakPoints<T extends { opicWeakPoints: string; phillyWeakPoints: string; travelWeakPoints: string }>(
  placeholders: T,
  goalId: string,
  coachWeakPoints: ReadonlyArray<string> | undefined,
  max: number = COACH_WEAK_POINTS_IN_PROMPT
): T {
  const field = weakPointFieldForGoal(goalId);
  if (!field || !coachWeakPoints || coachWeakPoints.length === 0) return placeholders;
  const key = field === "opic" ? "opicWeakPoints" : field === "philly" ? "phillyWeakPoints" : "travelWeakPoints";
  const current = placeholders[key];
  const items = coachWeakPoints
    .map((w) => (typeof w === "string" ? w.replace(/\s+/g, " ").trim() : ""))
    .filter((w) => w && !current.toLowerCase().includes(w.toLowerCase()))
    .slice(0, max)
    .map((w) => (w.length > 100 ? `${w.slice(0, 99).trim()}…` : w));
  if (items.length === 0) return placeholders;
  const added = `Also told to the coach: ${items.join("; ")}`;
  return { ...placeholders, [key]: isBlankWeakPoints(current) ? added : `${current}\n${added}` };
}
