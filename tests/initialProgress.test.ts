import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { changedProgress, initialProgressMap } from '../src/ui/onboarding/initialProgress.ts';

const root = path.resolve(import.meta.dirname, '..');
const lessons = (n: number) => Array.from({ length: n }, (_, i) => ({ index: i + 1 }));
const goals = [
  { id: 'opic', status: 'active', nextLessonIndex: 10, lessons: lessons(14) },
  { id: 'philly', status: 'active', nextLessonIndex: 2, lessons: lessons(10) },
  { id: 'travel', status: 'paused', nextLessonIndex: 1, lessons: lessons(8) },
  { id: 'bluey', status: 'done', nextLessonIndex: 6, lessons: lessons(6) },
];

test('PG-03: reset mode opens on every goal\'s CURRENT lesson, not the hard-coded OPIc 4', () => {
  const m = initialProgressMap(goals, 'reset');
  assert.equal(m.opic, 10);
  assert.equal(m.philly, 2);
  assert.equal(m.travel, 1);
  // a finished goal shows its last lesson
  assert.equal(m.bluey, 6);
});

test('PG-03: onboarding mode keeps the first-run suggestion (OPIc 4) and uses stored lessons for the rest', () => {
  const m = initialProgressMap(goals, 'onboarding');
  assert.equal(m.opic, 4);
  assert.equal(m.philly, 2);
});

test('PG-03: a stored index with no matching lesson (old last+1 data) falls back to the last lesson', () => {
  const m = initialProgressMap([{ id: 'opic', status: 'active', nextLessonIndex: 15, lessons: lessons(14) }], 'reset');
  assert.equal(m.opic, 14);
});

test('PG-03: saving without touching anything writes nothing (current values in = no change out)', () => {
  assert.deepEqual(changedProgress(goals, initialProgressMap(goals, 'reset')), []);
});

test('PG-03: only the tracks that changed are saved', () => {
  const chosen = { ...initialProgressMap(goals, 'reset'), philly: 5 };
  assert.deepEqual(changedProgress(goals, chosen), [{ goalId: 'philly', nextLessonIndex: 5, reactivate: false }]);
});

test('PG-03: choosing an earlier lesson on a finished track is an explicit restart: it becomes active again', () => {
  const chosen = { ...initialProgressMap(goals, 'reset'), bluey: 1 };
  assert.deepEqual(changedProgress(goals, chosen), [{ goalId: 'bluey', nextLessonIndex: 1, reactivate: true }]);
});

test('PG-03: values that are not a real lesson of that goal are ignored', () => {
  assert.deepEqual(changedProgress(goals, { opic: 99, philly: Number.NaN }), []);
});

test('PG-03: the modal has reset/onboarding mode, a 취소 button, an error line, and no hard-coded 4 in reset', () => {
  const src = fs.readFileSync(path.join(root, 'src/ui/onboarding/InitialProgressModal.tsx'), 'utf8');
  assert.match(src, /mode\?: InitialProgressMode/);
  assert.match(src, /initialProgressMap\(goals, mode\)/);
  assert.match(src, /onCancel/);
  assert.match(src, />\s*취소\s*</);
  assert.match(src, /catch \(err\)[\s\S]*setSaveError/);
  assert.match(src, /role="alert"/);
  assert.doesNotMatch(src, /init\[g\.id\] = 4/);
});

test('PG-03: App saves only changed tracks in one batch, passes the mode, and lets reset be cancelled', () => {
  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const handler = app.slice(app.indexOf('const handleSaveInitialProgress'), app.indexOf('// Re-read goals after something changed'));
  assert.match(handler, /saveGoalsProgress\(uid, changedProgress\(goalsRef\.current, updatedProgress\)\)/);
  assert.doesNotMatch(handler, /for \(const \[goalId, lessonIndex\]/);
  assert.doesNotMatch(handler, /updateGoalProgress/);
  assert.match(app, /mode=\{initialProgressMode\}/);
  assert.match(app, /onCancel=\{\(\) => setShowInitialProgressModal\(false\)\}/);
  assert.match(app, /setInitialProgressMode\("reset"\)/);
  const db = fs.readFileSync(path.join(root, 'src/services/firebase/db.ts'), 'utf8');
  const batch = db.slice(db.indexOf('export async function saveGoalsProgress'), db.indexOf('Existing goal documents must never'));
  assert.match(batch, /writeBatch\(db\)/);
  assert.match(batch, /batch\.commit\(\)/);
});
