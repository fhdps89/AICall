import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { persistQuizResult, type QuizAttemptInput } from '../src/services/mistakes/quizPersist.ts';
import { maskNaturalTokens } from '../src/services/mistakes/quizHint.ts';

const root = path.resolve(import.meta.dirname, '..');
const attempt: QuizAttemptInput = {
  mistakeId: 'm1',
  mode: 'type',
  answer: 'I went home',
  passed: true,
  feedback: 'ok',
  createdAt: '2026-11-29T00:00:00.000Z',
};

test('QZ-11: state is saved before the attempt log', async () => {
  const order: string[] = [];
  const res = await persistQuizResult(
    {
      recordOutcome: async () => {
        order.push('state');
        return { status: 'reviewing', stage: 3, nextReviewAt: '2026-12-02' };
      },
      saveAttempt: async () => {
        order.push('attempt');
      },
    },
    'u1',
    attempt
  );
  assert.deepEqual(order, ['state', 'attempt']);
  assert.equal(res.stateSaved, true);
  assert.equal(res.attemptSaved, true);
  assert.equal(res.outcome?.stage, 3);
});

test('QZ-11: a failed attempt log does not undo or hide the saved state', async () => {
  const res = await persistQuizResult(
    {
      recordOutcome: async () => ({ status: 'graduated', stage: 14, nextReviewAt: '' }),
      saveAttempt: async () => {
        throw new Error('rules denied');
      },
    },
    'u1',
    attempt
  );
  assert.equal(res.stateSaved, true);
  assert.equal(res.attemptSaved, false);
  assert.equal(res.outcome?.status, 'graduated');
});

test('QZ-11: a failed state write is reported (「저장 실패」) and the attempt is still logged', async () => {
  let attempts = 0;
  const res = await persistQuizResult(
    {
      recordOutcome: async () => {
        throw new Error('offline');
      },
      saveAttempt: async () => {
        attempts++;
      },
    },
    'u1',
    attempt
  );
  assert.equal(res.stateSaved, false);
  assert.equal(res.outcome, undefined);
  assert.equal(attempts, 1);
});

test('QZ-10: hint masks every English word of naturalPhrase, case-insensitively, and keeps the rest', () => {
  const reason = '과거 일을 말할 때는 "went"가 맞고 Go 는 현재형이에요. to 도 필요해요.';
  const masked = maskNaturalTokens(reason, 'I went to the park');
  assert.ok(!/went/i.test(masked));
  assert.ok(!/\bto\b/.test(masked));
  assert.ok(masked.includes('Go'));
  assert.ok(masked.includes('과거 일을 말할 때는'));
  assert.equal(maskNaturalTokens('전치사를 확인하세요', 'I went'), '전치사를 확인하세요');
  assert.equal(maskNaturalTokens('"Don’t" 를 쓰세요', "I don't know"), '"___" 를 쓰세요');
});

test('QZ-09/10/11 wiring: QuizModal folds the hint, masks it, offers meaning retry + fallback, and saves via persistQuizResult', () => {
  const src = fs.readFileSync(path.join(root, 'src/ui/quiz/QuizModal.tsx'), 'utf8');
  // hint is folded by default and masked
  assert.match(src, /useState<boolean>\(false\);\s*\n/);
  assert.match(src, /setShowHint\(\(v\) => !v\)/);
  assert.match(src, /maskNaturalTokens\(currentItem\.mistake\.reason,\s*currentItem\.mistake\.naturalPhrase\)/);
  assert.ok(src.includes('힌트 보기'));
  // meaning retry + myPhrase fallback
  assert.ok(src.includes('quiz-meaning-retry'));
  assert.ok(src.includes('quiz-meaning-fallback'));
  assert.match(src, /handleRetryMeanings/);
  // state write goes through the single transition (recordQuizOutcome), never the old immediate graduation
  assert.ok(src.includes('recordQuizOutcome'));
  assert.equal(src.includes('graduateMistakeAfterQuiz'), false);
  const stateIdx = src.indexOf('recordOutcome: recordQuizOutcome');
  const attemptIdx = src.indexOf('saveAttempt: saveQuizAttempt');
  assert.ok(stateIdx > 0 && attemptIdx > stateIdx);
  // 「저장 실패」 badge
  assert.ok(src.includes('저장 실패'));
  assert.match(src, /!gradeResult\.stateSaved/);
  // PR-04 invariants stay
  assert.match(src, /\},\s*\[isOpen\]\)/);
  assert.match(src, /setMeaningMap\(\(prev\)\s*=>\s*\(\{\s*\.\.\.prev,\s*\.\.\.added\s*\}\)\)/);
});

test('NEW-05 wiring: LectureModal locks completion with completingRef and completeLecture claims listenedAt first', () => {
  const modal = fs.readFileSync(path.join(root, 'src/ui/lecture/LectureModal.tsx'), 'utf8');
  assert.match(modal, /completingRef\s*=\s*useRef\(false\)/);
  assert.match(modal, /if \(done \|\| completingRef\.current\) return;/);
  assert.match(modal, /finally \{\s*completingRef\.current = false;/);
  const svc = fs.readFileSync(path.join(root, 'src/services/lecture/lectureService.ts'), 'utf8');
  assert.match(svc, /completeLectureWith\(/);
  assert.match(svc, /runTransaction\(db/);
});

test('X-08 wiring: db.ts routes quiz, lecture, and call outcomes through applyMistakeOutcome only', () => {
  const dbSrc = fs.readFileSync(path.join(root, 'src/services/firebase/db.ts'), 'utf8');
  assert.equal(dbSrc.includes('graduateMistakeAfterQuiz'), false);
  assert.match(dbSrc, /applyMistakeOutcome\(snap\.data\(\) as MistakeData, event, getKSTToday\(\)\)/);
  for (const ev of ['lesson_complete', 'quiz_pass', 'quiz_fail', 'call_used_correctly', 'call_repeated']) {
    assert.ok(dbSrc.includes(`"${ev}"`), `${ev} wired`);
  }
  // no leftover hand-written transitions
  assert.equal(/status:\s*"graduated"/.test(dbSrc), false);
  assert.equal(/nextStage = 3|stage: 1,\s*\n\s*nextReviewAt: tomorrow/.test(dbSrc), false);
});
