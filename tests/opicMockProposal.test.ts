import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  deadlineKstDay,
  diffDaysKst,
  hasOpicMockProposal,
  isInOpicMockWindow,
  opicMockSystemKey,
} from '../src/data/opicMockProposal.ts';

const root = path.resolve(import.meta.dirname, '..');

test('NEW-06: diffDaysKst is a pure KST calendar-date difference, across the KST midnight boundary', () => {
  // 2026-11-29 23:59:59 KST (= 14:59:59Z) vs 2026-11-30 00:00:00 KST (= 15:00:00Z)
  assert.equal(diffDaysKst('2026-12-13', Date.parse('2026-11-29T14:59:59.000Z')), 14);
  assert.equal(diffDaysKst('2026-12-13', Date.parse('2026-11-29T15:00:00.000Z')), 13);
  // same instant of day does not matter: morning and evening of one KST day give one answer
  assert.equal(diffDaysKst('2026-12-13', Date.parse('2026-11-29T00:00:00.000Z')), 14);
  assert.equal(diffDaysKst('2026-12-13', Date.parse('2026-11-29T12:00:00.000Z')), 14);
  assert.equal(diffDaysKst('2026-12-06', Date.parse('2026-11-29T00:00:00.000Z')), 7);
  assert.equal(diffDaysKst('2026-11-29', Date.parse('2026-11-29T05:00:00.000Z')), 0);
  assert.equal(diffDaysKst('2026-11-28', Date.parse('2026-11-29T05:00:00.000Z')), -1);
});

test('NEW-06: the old formula was off by one near the boundary; the new one is not', () => {
  const now = Date.parse('2026-11-29T14:59:00.000Z'); // 23:59 KST on 11-29
  const old = Math.round((new Date('2026-12-13').getTime() - (now + 9 * 3600000)) / (24 * 3600000));
  assert.equal(old, 13); // wrong: D-14 reported as D-13
  assert.equal(diffDaysKst('2026-12-13', now), 14);
});

test('diffDaysKst accepts a full ISO deadline by its KST day and rejects garbage', () => {
  assert.equal(deadlineKstDay('2026-12-13T00:00:00.000Z'), '2026-12-13');
  assert.equal(deadlineKstDay('2026-12-13T16:00:00.000Z'), '2026-12-14'); // 01:00 KST next day
  assert.equal(diffDaysKst('nope', Date.now()), null);
  assert.equal(diffDaysKst('2026-02-30', Date.now()), null);
  assert.equal(diffDaysKst(undefined, Date.now()), null);
});

test('window is D-14 .. D-7 inclusive', () => {
  assert.equal(isInOpicMockWindow(14), true);
  assert.equal(isInOpicMockWindow(7), true);
  assert.equal(isInOpicMockWindow(15), false);
  assert.equal(isInOpicMockWindow(6), false);
  assert.equal(isInOpicMockWindow(null), false);
});

test('PG-04: systemKey is "opic_mock:" + deadline', () => {
  assert.equal(opicMockSystemKey('2026-12-13'), 'opic_mock:2026-12-13');
});

test('PG-04: duplicate check is by systemKey (any status), not by words in the text', () => {
  const key = opicMockSystemKey('2026-12-13');
  for (const status of ['proposed', 'approved', 'rejected', 'reverted']) {
    assert.equal(hasOpicMockProposal([{ systemKey: key, status }], '2026-12-13'), true, status);
  }
  // a different exam date is a different proposal
  assert.equal(hasOpicMockProposal([{ systemKey: opicMockSystemKey('2027-03-01'), status: 'proposed' }], '2026-12-13'), false);
  // a coach change that merely mentions "OPIc 시험" / "모의고사" no longer blocks it
  assert.equal(
    hasOpicMockProposal(
      [{ requestedText: 'OPIc 시험 준비 어떻게 해요', status: 'approved', systemKey: undefined }],
      '2026-12-13'
    ),
    false
  );
  assert.equal(hasOpicMockProposal([], '2026-12-13'), false);
});

test('PG-04: QA previews never count; old text-keyed proposals count once handled, but an old expired "proposed" one does not block', () => {
  const key = opicMockSystemKey('2026-12-13');
  assert.equal(hasOpicMockProposal([{ systemKey: key, status: 'proposed', qaPreview: true }], '2026-12-13'), false);
  const legacy = (status: string) => ({
    status,
    requestedText: 'OPIc 시험일(2026-12-13) D-14 대비 1~2주 전 실전 모의고사 집중 배치 제안',
  });
  assert.equal(hasOpicMockProposal([legacy('rejected')], '2026-12-13'), true);
  assert.equal(hasOpicMockProposal([legacy('approved')], '2026-12-13'), true);
  assert.equal(hasOpicMockProposal([legacy('proposed')], '2026-12-13'), false);
});

test('HomeScreen creates the proposal as a system proposal with systemKey + expiresAt, and keeps the qaPreview exclusion', () => {
  const src = fs.readFileSync(path.join(root, 'src/ui/home/HomeScreen.tsx'), 'utf8');
  assert.match(src, /source: "system"/);
  assert.match(src, /systemKey: opicMockSystemKey\(deadline\)/);
  assert.match(src, /expiresAt: examDay/);
  assert.match(src, /diffDaysKst\(deadline, Date\.now\(\)\)/);
  assert.doesNotMatch(src, /new Date\(opicGoal\.deadline\)/);
  assert.match(src, /const alreadyProposed = existingChanges\.some\([\s\S]*?!c\.qaPreview/);
});

test('CoachModal history tab has a 거절 button for waiting proposals, and system proposals skip the stale-progress guard', () => {
  const src = fs.readFileSync(path.join(root, 'src/ui/coach/CoachModal.tsx'), 'utf8');
  const hist = src.slice(src.indexOf('const histGate = canApplyPendingProposal'));
  assert.match(hist.slice(0, 2500), /handleRejectChange\(change\.id\)/);
  assert.match(src, /isProgressChange\(targetChange\.after\) && !isSystemProposal\(targetChange\)/);
});
