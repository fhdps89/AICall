import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  planApplyOutcome,
  planRevertOutcome,
  referencedGoalIds,
  type ChangeLike,
  type GoalNow,
} from '../src/data/planChangeApply.ts';

const root = path.resolve(import.meta.dirname, '..');
const lessons = Array.from({ length: 14 }, (_, i) => ({ index: i + 1 }));
const pattern = { mon: ['opic'], tue: ['philly'], wed: ['travel'], thu: ['opic'], fri: ['travel'], sat: ['opic'], sun: [] };
const plan = { weeklyPattern: pattern, minutesPerDay: 25 };
const goalsNow: GoalNow[] = [
  { id: 'opic', lessons, nextLessonIndex: 9, status: 'active', lessonsPerCall: 2 },
  { id: 'philly', lessons, nextLessonIndex: 3, status: 'active' },
];
const QA_MSG = 'QA 미리보기 제안은 실제 진도에 반영하지 않아요.';

function proposed(after: ChangeLike['after'], extra: Partial<ChangeLike> = {}): ChangeLike {
  return { status: 'proposed', before: {}, after, ...extra };
}

test('referencedGoalIds collects goal patch keys and weekly-pattern ids', () => {
  const ids = referencedGoalIds({
    plan: { weeklyPattern: { mon: ['opic'], sat: 'travel' } },
    goals: { philly: { nextLessonIndex: 2 } },
  });
  assert.deepEqual(ids.sort(), ['opic', 'philly', 'travel']);
  assert.deepEqual(referencedGoalIds(undefined), []);
});

test('PG-12: apply records "before" from LIVE data, not the stale proposal snapshot, and writes only what changes', () => {
  const out = planApplyOutcome({
    change: proposed(
      { goals: { opic: { nextLessonIndex: 14, status: 'active' } } },
      { before: { goals: { opic: { nextLessonIndex: 6 } } } } // stale: progress is 9 now
    ),
    goalsNow,
    currentPlan: plan,
    qaPreviewMessage: QA_MSG,
  });
  assert.deepEqual(out.before.goals, { opic: { nextLessonIndex: 9, status: 'active' } });
  assert.deepEqual(out.goals, [{ goalId: 'opic', updates: { nextLessonIndex: 14, status: 'active' } }]);
  assert.equal(out.plan, undefined);
});

test('PG-12: apply merges plan days and keeps the rest of the plan', () => {
  const out = planApplyOutcome({
    change: proposed({ plan: { weeklyPattern: { mon: ['philly'] } } }),
    goalsNow,
    currentPlan: plan,
    qaPreviewMessage: QA_MSG,
  });
  assert.deepEqual(out.plan?.weeklyPattern.mon, ['philly']);
  assert.deepEqual(out.plan?.weeklyPattern.tue, ['philly']);
  assert.equal(out.plan?.minutesPerDay, 25);
  assert.deepEqual(out.before.plan?.weeklyPattern?.mon, ['opic']);
});

test('PG-12: a change that is not "proposed" (e.g. approved by the other tab) is refused, so it is applied once', () => {
  assert.throws(
    () => planApplyOutcome({ change: { ...proposed({ goals: { opic: { nextLessonIndex: 14 } } }), status: 'approved' }, goalsNow, currentPlan: plan, qaPreviewMessage: QA_MSG }),
    /이미 처리된 요청입니다\. \(현재 상태: approved\)/
  );
});

test('PG-12: QA preview, missing change and "nothing usable" all throw with a message instead of silently succeeding', () => {
  assert.throws(
    () => planApplyOutcome({ change: proposed({ goals: { opic: { nextLessonIndex: 14 } } }, { qaPreview: true }), goalsNow, currentPlan: plan, qaPreviewMessage: QA_MSG }),
    new RegExp(QA_MSG)
  );
  assert.throws(() => planApplyOutcome({ change: null, goalsNow, currentPlan: plan, qaPreviewMessage: QA_MSG }), /찾을 수 없습니다/);
  // lesson 99 does not exist, unknown goal: nothing usable
  assert.throws(
    () => planApplyOutcome({ change: proposed({ goals: { opic: { nextLessonIndex: 99 }, ghost: { nextLessonIndex: 1 } } }), goalsNow, currentPlan: plan, qaPreviewMessage: QA_MSG }),
    /적용할 수 있는 변경 내용이 없어요/
  );
});

test('PG-12: revert restores only what the change touched and skips goals that no longer exist', () => {
  const approved: ChangeLike = {
    status: 'approved',
    before: { goals: { opic: { nextLessonIndex: 9, status: 'active' }, gone: { nextLessonIndex: 2 } }, plan: { weeklyPattern: { mon: ['opic'] }, minutesPerDay: 25 } },
    after: { goals: { opic: { nextLessonIndex: 14, status: 'active' }, gone: { nextLessonIndex: 5 } }, plan: { weeklyPattern: { mon: ['philly'] } } },
  };
  const out = planRevertOutcome({
    change: approved,
    currentPlan: { weeklyPattern: { ...pattern, mon: ['philly'], tue: ['travel'] }, minutesPerDay: 30 },
    defaultPattern: pattern,
    existingGoalIds: new Set(['opic']),
  });
  assert.deepEqual(out.goals, [{ goalId: 'opic', updates: { nextLessonIndex: 9, status: 'active' } }]);
  assert.deepEqual(out.plan?.weeklyPattern.mon, ['opic']);
  assert.deepEqual(out.plan?.weeklyPattern.tue, ['travel']); // untouched day keeps its current value
  assert.equal(out.plan?.minutesPerDay, 30); // minutes were not part of the change
});

test('PG-12: reverting something that is not approved throws; a deadline the change added is removed', () => {
  assert.throws(
    () => planRevertOutcome({ change: { status: 'proposed' }, currentPlan: plan, defaultPattern: pattern, existingGoalIds: new Set() }),
    /승인된\(approved\) 변경사항만/
  );
  const out = planRevertOutcome({
    change: { status: 'approved', before: { goals: { opic: {} } }, after: { goals: { opic: { deadline: '2026-12-13' } } } },
    currentPlan: plan,
    defaultPattern: pattern,
    existingGoalIds: new Set(['opic']),
  });
  assert.deepEqual(out.goals, [{ goalId: 'opic', updates: {}, deleteDeadline: true }]);
});

test('PG-12: db.ts runs apply and revert inside runTransaction and no longer swallows write errors', () => {
  const db = fs.readFileSync(path.join(root, 'src/services/firebase/db.ts'), 'utf8');
  const start = db.indexOf('export async function applyPlanChange');
  const end = db.indexOf('export async function rejectPlanChange');
  const body = db.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.equal((body.match(/await runTransaction\(db,/g) || []).length, 2);
  assert.doesNotMatch(body, /\.catch\(\(\) => \{\}\)/);
  assert.doesNotMatch(body, /updateDoc\(/);
  assert.doesNotMatch(body, /saveUserPlan\(/);
  // reads (tx.get) happen in the transaction; the status change is a tx write
  assert.match(body, /tx\.get\(changeRef\)/);
  assert.match(body, /tx\.update\(changeRef, \{\s*status: "approved"/);
  assert.match(body, /tx\.update\(changeRef, \{\s*status: "reverted"/);
  // QA block stays inside applyPlanChange
  assert.match(body, /if \(data\.qaPreview\) \{\s*throw new Error\(QA_PREVIEW_APPLY_REPLY\)/);
});

test('PG-12: the UI shows apply / revert errors to the user instead of ignoring them', () => {
  const src = fs.readFileSync(path.join(root, 'src/ui/coach/CoachModal.tsx'), 'utf8');
  assert.match(src, /alert\(`적용 오류: \$\{errMsg\}`\)/);
  assert.match(src, /alert\(`되돌리기 오류: \$\{friendlyError\(err\)\}`\)/);
});

test('referencedGoalIds drops ids that cannot be a Firestore document id (gate r1)', () => {
  const ids = referencedGoalIds({
    goals: { '': { nextLessonIndex: 2 }, 'a/b': { nextLessonIndex: 2 }, opic: { nextLessonIndex: 3 } },
    plan: { weeklyPattern: { mon: ['.', '..', 'travel'], tue: '  ' } },
  });
  assert.deepEqual(ids.sort(), ['opic', 'travel']);
});

test('home 「진도 바꾸기」 on a finished track reopens it (status active) (gate r1)', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const db = fs.readFileSync(path.join(process.cwd(), 'src/services/firebase/db.ts'), 'utf8');
  const handler = app.slice(app.indexOf('const handleUpdateGoalProgress'), app.indexOf('const handleRestartTrack'));
  assert.match(handler, /status === "done"/);
  assert.match(handler, /updateGoalProgress\(uid, goalId, nextLessonIndex, \{ reactivate \}\)/);
  assert.match(handler, /reactivate \? \{ status: "active" as const \}/);
  const fn = db.slice(db.indexOf('export async function updateGoalProgress'), db.indexOf('export async function saveGoalsProgress'));
  assert.match(fn, /opts\.reactivate \? \{ status: "active" \}/);
});
