import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('PG-01: db advance returns "completed" and marks the goal done instead of storing last+1', () => {
  const db = read('src/services/firebase/db.ts');
  const fn = db.slice(db.indexOf('export async function advanceGoalAfterCompletedCall'), db.indexOf('export async function restartGoalTrack'));
  assert.match(fn, /goalAdvanceAfterCompletedCall\(/);
  assert.match(fn, /status: "done"/);
  assert.match(fn, /return "completed"/);
  assert.doesNotMatch(fn, /nextIndexAfterCompletedCall/);
});

test('PG-01: restart is the only backward move, and its comment says it is the learner\'s explicit action', () => {
  const db = read('src/services/firebase/db.ts');
  const at = db.indexOf('export async function restartGoalTrack');
  assert.match(db.slice(at - 600, at), /learner's explicit button press/);
  assert.match(db.slice(at, at + 900), /status: "active"/);
  const pace = read('src/data/lessonPace.ts');
  assert.match(pace, /explicit 「1과부터 다시 시작」/);
  // restartGoalTrack is only called from the App handler wired to the home card
  const app = read('src/App.tsx');
  assert.equal((app.match(/restartGoalTrack\(/g) || []).length, 1);
  assert.match(app, /onRestartTrack=\{handleRestartTrack\}/);
});

test('PG-01: the home card for a finished track offers 1과부터 다시 시작 / 다른 트랙 선택 and is checked before the "loading" fallback', () => {
  const home = read('src/ui/home/HomeScreen.tsx');
  const card = home.indexOf('data-testid="track-complete-card"');
  const lesson = home.indexOf(') : todayGoal && currentLesson ? (');
  const loading = home.indexOf('목표 데이터를 불러오는 중입니다');
  assert.ok(card > 0 && card < lesson && lesson < loading);
  assert.match(home, /1과부터 다시 시작/);
  assert.match(home, /다른 트랙 선택/);
  assert.match(home, /트랙 완료 · \{todayGoal\.title\}/);
  // a finished track has no current lesson, so no start-call button / banner can point at it
  assert.match(home, /const currentLesson = todayTrackComplete\s*\? undefined/);
  assert.match(home, /isTrackComplete\(todayGoal\)/);
  // restart errors are shown
  assert.match(home, /restartError/);
});
