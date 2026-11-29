/**
 * Pure rules for the home screen's automatic 「OPIc 모의고사 배치」 proposal (PG-04, NEW-06).
 * Kept free of Firebase and DOM so plain node can load it directly.
 */
import { kstTodayStr } from "./progressAdjust.ts";

/** The proposal is made when the exam is 7 ~ 14 days away. */
export const OPIC_MOCK_MIN_DAYS = 7;
export const OPIC_MOCK_MAX_DAYS = 14;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** A goal deadline as a KST `YYYY-MM-DD` day, or null when it is not a usable date. */
export function deadlineKstDay(deadline: unknown): string | null {
  if (typeof deadline !== "string" || !deadline) return null;
  if (YMD.test(deadline)) {
    const [y, m, d] = deadline.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? deadline : null;
  }
  const ms = Date.parse(deadline);
  return Number.isFinite(ms) ? kstTodayStr(ms) : null;
}

function dayNumber(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}

/**
 * Whole days from today (KST) to the deadline day (KST), counted as a pure calendar-date
 * difference. The old code subtracted `new Date(deadline)` (UTC midnight) from "now + 9h" and
 * rounded, which put D-14 ~ D-7 one day off depending on the time of day (NEW-06).
 * Returns null when the deadline is not a usable date.
 */
export function diffDaysKst(deadline: unknown, nowMs: number): number | null {
  const day = deadlineKstDay(deadline);
  if (!day) return null;
  return dayNumber(day) - dayNumber(kstTodayStr(nowMs));
}

/** Whether `diffDays` falls inside the proposal window. */
export function isInOpicMockWindow(diffDays: number | null): diffDays is number {
  return diffDays !== null && diffDays >= OPIC_MOCK_MIN_DAYS && diffDays <= OPIC_MOCK_MAX_DAYS;
}

/** Stable key of one exam's mock-exam proposal, stored on the planChange as `systemKey`. */
export function opicMockSystemKey(deadline: string): string {
  return "opic_mock:" + (deadlineKstDay(deadline) ?? deadline);
}

export interface ExistingChangeLike {
  status?: string;
  qaPreview?: boolean;
  systemKey?: string;
  requestedText?: string;
}

/**
 * True when this exam already has a mock-exam proposal, so it must not be created again.
 * Matches on `systemKey`. Proposals saved before `systemKey` existed are recognised by their text,
 * but only once handled (approved / rejected / reverted): an old still-"proposed" one expired
 * after 10 minutes and could never be approved, so it must not block the new, approvable one.
 * A rejected proposal counts, so the learner is not asked again after saying no.
 */
export function hasOpicMockProposal(changes: readonly ExistingChangeLike[], deadline: string): boolean {
  const key = opicMockSystemKey(deadline);
  const day = deadlineKstDay(deadline) ?? deadline;
  return changes.some((c) => {
    if (c.qaPreview) return false;
    if (c.systemKey) return c.systemKey === key;
    return (
      c.status !== undefined &&
      c.status !== "proposed" &&
      typeof c.requestedText === "string" &&
      c.requestedText.includes(`OPIc 시험일(${day})`)
    );
  });
}
