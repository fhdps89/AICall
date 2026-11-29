/**
 * Pure part of approving / reverting a plan change (PG-12): given what a Firestore transaction
 * has read, work out what to write. db.ts reads inside `runTransaction`, calls these, and writes
 * the result in the same transaction, so the check, the goal/plan update and the status change
 * succeed or fail together. No Firebase here, so plain node can load it.
 */
import { isEmptyPlanChange, normalizeLessonsPerCall, sanitizePlanChangeAfter } from "./planValidation.ts";
import type { DayKey, GoalShape } from "./planValidation.ts";

type Pattern = Partial<Record<DayKey, string[]>>;

export interface PlanLike {
  weeklyPattern: Pattern;
  minutesPerDay: number;
}

export interface GoalPatch {
  nextLessonIndex?: number;
  lessonsPerCall?: number;
  deadline?: string;
  status?: "active" | "paused" | "done";
}

export interface ChangeSnapshot {
  plan?: { weeklyPattern?: Pattern; minutesPerDay?: number };
  goals?: Record<string, GoalPatch>;
}

export interface ChangeLike {
  status?: string;
  qaPreview?: boolean;
  before?: ChangeSnapshot;
  after?: ChangeSnapshot;
}

export interface GoalNow extends GoalShape {
  nextLessonIndex?: number;
  lessonsPerCall?: number;
  deadline?: string;
  status?: "active" | "paused" | "done";
}

export interface GoalWrite {
  goalId: string;
  updates: Record<string, unknown>;
  /** The goal had no deadline before this change: remove the one it added. */
  deleteDeadline?: boolean;
}

/** Goal ids a change refers to (goal patches and weekly-pattern days): what a transaction must read. */
export function referencedGoalIds(after: unknown): string[] {
  const ids = new Set<string>();
  if (!after || typeof after !== "object") return [];
  const a = after as { goals?: unknown; plan?: { weeklyPattern?: unknown } };
  if (a.goals && typeof a.goals === "object") {
    for (const id of Object.keys(a.goals as object)) ids.add(id);
  }
  const wp = a.plan?.weeklyPattern;
  if (wp && typeof wp === "object") {
    for (const v of Object.values(wp as Record<string, unknown>)) {
      if (typeof v === "string") ids.add(v);
      else if (Array.isArray(v)) for (const id of v) if (typeof id === "string") ids.add(id);
    }
  }
  // Only ids that can be a Firestore document id: the LLM may write "", "a/b", "." or "..", and reading
  // such a path inside the transaction would throw before the change is sanitised.
  return Array.from(ids).filter((id) => isSafeGoalDocId(id));
}

export function isSafeGoalDocId(id: string): boolean {
  return id.trim() !== "" && !id.includes("/") && id !== "." && id !== ".." && id.length <= 200;
}

export interface ApplyOutcome {
  /** What was really applied (after dropping values the app cannot use). Stored on the change. */
  after: ChangeSnapshot;
  /** The live values this change touches, read now (the proposal-time snapshot can be stale). */
  before: ChangeSnapshot;
  plan?: { weeklyPattern: Pattern; minutesPerDay: number };
  goals: GoalWrite[];
}

/**
 * Work out an approval. Throws an Error with the message to show when the change cannot be
 * applied: unknown, already handled, a QA preview, or nothing usable left.
 */
export function planApplyOutcome(o: {
  change: ChangeLike | null;
  goalsNow: readonly GoalNow[];
  currentPlan: PlanLike;
  qaPreviewMessage: string;
}): ApplyOutcome {
  const data = o.change;
  if (!data) throw new Error("계획 변경 요청을 찾을 수 없습니다.");
  if (data.status !== "proposed") {
    throw new Error(`이미 처리된 요청입니다. (현재 상태: ${data.status})`);
  }
  if (data.qaPreview) {
    throw new Error(o.qaPreviewMessage);
  }

  // The coach (LLM) wrote this change: keep only values that fit the app's data.
  const after = sanitizePlanChangeAfter(data.after, o.goalsNow as GoalShape[]) as ChangeSnapshot;
  if (isEmptyPlanChange(after as Parameters<typeof isEmptyPlanChange>[0])) {
    throw new Error("이 제안에는 적용할 수 있는 변경 내용이 없어요. 코치에게 다시 요청해 주세요.");
  }

  const before: ChangeSnapshot = {};
  const out: ApplyOutcome = { after, before, goals: [] };

  if (after.plan) {
    before.plan = { weeklyPattern: o.currentPlan.weeklyPattern, minutesPerDay: o.currentPlan.minutesPerDay };
    out.plan = {
      weeklyPattern: { ...o.currentPlan.weeklyPattern, ...(after.plan.weeklyPattern || {}) },
      minutesPerDay: after.plan.minutesPerDay || o.currentPlan.minutesPerDay,
    };
  }

  if (after.goals) {
    before.goals = {};
    for (const [goalId, patch] of Object.entries(after.goals)) {
      const g = o.goalsNow.find((x) => x.id === goalId);
      if (!g) continue; // sanitizePlanChangeAfter already dropped unknown goals
      before.goals[goalId] = {
        ...(typeof patch.nextLessonIndex === "number" ? { nextLessonIndex: g.nextLessonIndex } : {}),
        ...(typeof patch.lessonsPerCall === "number"
          ? { lessonsPerCall: normalizeLessonsPerCall(g.lessonsPerCall) }
          : {}),
        ...(patch.deadline !== undefined ? { deadline: g.deadline ?? "" } : {}),
        ...(patch.status ? { status: g.status } : {}),
      };
      const updates: Record<string, unknown> = {};
      if (typeof patch.nextLessonIndex === "number") updates.nextLessonIndex = patch.nextLessonIndex;
      if (typeof patch.lessonsPerCall === "number") updates.lessonsPerCall = patch.lessonsPerCall;
      if (patch.deadline !== undefined) updates.deadline = patch.deadline;
      if (patch.status) updates.status = patch.status;
      out.goals.push({ goalId, updates });
    }
  }
  return out;
}

export interface RevertOutcome {
  plan?: { weeklyPattern: Pattern; minutesPerDay: number };
  goals: GoalWrite[];
}

/**
 * Work out a revert: only what this change touched (`after`) goes back to its recorded `before`;
 * everything else (lessons done on other tracks since the approval) stays as it is now.
 * Goals that no longer exist are skipped. Throws when the change is not an approved one.
 */
export function planRevertOutcome(o: {
  change: ChangeLike | null;
  currentPlan: PlanLike;
  defaultPattern: Pattern;
  existingGoalIds: ReadonlySet<string>;
}): RevertOutcome {
  const data = o.change;
  if (!data) throw new Error("계획 변경 요청을 찾을 수 없습니다.");
  if (data.status !== "approved") {
    throw new Error("승인된(approved) 변경사항만 되돌릴 수 있습니다.");
  }
  const out: RevertOutcome = { goals: [] };

  const afterPlan = data.after?.plan;
  if (afterPlan && data.before?.plan) {
    const beforePattern: Pattern = (data.before.plan.weeklyPattern as Pattern) || {};
    const restoredPattern: Pattern = { ...o.currentPlan.weeklyPattern };
    for (const day of Object.keys(afterPlan.weeklyPattern || {}) as DayKey[]) {
      restoredPattern[day] = beforePattern[day] || o.defaultPattern[day] || [];
    }
    out.plan = {
      weeklyPattern: restoredPattern,
      minutesPerDay:
        afterPlan.minutesPerDay !== undefined && data.before.plan.minutesPerDay
          ? data.before.plan.minutesPerDay
          : o.currentPlan.minutesPerDay,
    };
  }

  if (data.after?.goals) {
    for (const [goalId, afterPatch] of Object.entries(data.after.goals)) {
      if (!o.existingGoalIds.has(goalId)) continue;
      const beforePatch: GoalPatch = data.before?.goals?.[goalId] || {};
      const updates: Record<string, unknown> = {};
      let deleteDeadline = false;
      if (typeof afterPatch.nextLessonIndex === "number" && typeof beforePatch.nextLessonIndex === "number") {
        updates.nextLessonIndex = beforePatch.nextLessonIndex;
      }
      if (typeof afterPatch.lessonsPerCall === "number" && typeof beforePatch.lessonsPerCall === "number") {
        updates.lessonsPerCall = beforePatch.lessonsPerCall;
      }
      if (afterPatch.deadline !== undefined) {
        if (beforePatch.deadline) updates.deadline = beforePatch.deadline;
        else deleteDeadline = true; // No deadline before → remove the one this change added
      }
      if (afterPatch.status && beforePatch.status) updates.status = beforePatch.status;
      out.goals.push({ goalId, updates, ...(deleteDeadline ? { deleteDeadline } : {}) });
    }
  }
  return out;
}
