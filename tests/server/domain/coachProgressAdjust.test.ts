import { describe, expect, it } from 'vitest';
import {
  buildProgressProposal,
  classifyQuickReply,
  reconcileProgressIntent,
  withObjectJosa,
  withTopicJosa,
  type ProgressContext,
} from '../../../server/domain/coach/progressAdjust.js';
import { planApplyOutcome, PlanChangeApplyError } from '../../../server/domain/coach/planChangeApply.js';

const ctx = (over: Partial<ProgressContext> = {}): ProgressContext => ({
  listLabel: '미국 여행',
  lessonCount: 30,
  currentIndex: 3,
  completed: false,
  lessonsPerCall: 1,
  completedCalls: 3,
  weeklyPattern: null,
  lessonTime: null,
  todayKst: '2026-12-04',
  ...over,
});

describe('progressAdjust (ported pure functions, QA/multi-track branches removed)', () => {
  it('reconciles intent from Korean cues', () => {
    expect(reconcileProgressIntent('pull_forward', '내일로 미뤄줘')).toEqual({ intent: 'postpone' });
    expect(reconcileProgressIntent('pull_forward', '앞으로 계속 2과씩')).toEqual({ intent: 'set_pace' });
    expect(reconcileProgressIntent('set_pace', '한 번만 3과 점프')).toEqual({ intent: 'pull_forward' });
    expect(reconcileProgressIntent('set_pace', '원래 속도로')).toEqual({ intent: 'set_pace', forceDays: 1 });
  });

  it('clamps pull_forward to 7 and set_pace to 3', () => {
    const pf = buildProgressProposal({ intent: 'pull_forward', days: 12 }, ctx());
    expect(pf).toMatchObject({ type: 'proposal', after: { anchor_lesson_index: 10 } });
    const sp = buildProgressProposal({ intent: 'set_pace', days: 9 }, ctx({ userText: '매 통화 9과씩' }));
    expect(sp).toMatchObject({ type: 'proposal', after: { lessons_per_call: 3, anchor_lesson_index: 3, anchor_completed_calls: 3 } });
  });

  it('unknown intents (switch_curriculum, add_topic) are invalid', () => {
    expect(buildProgressProposal({ intent: 'switch_curriculum' }, ctx()).type).toBe('invalid');
    expect(buildProgressProposal({ intent: 'add_topic' }, ctx()).type).toBe('invalid');
  });

  it('quick replies only approve/reject with a pending card', () => {
    expect(classifyQuickReply('응!', { hasPending: true })).toBe('approve');
    expect(classifyQuickReply('응', { hasPending: false })).toBeNull();
    expect(classifyQuickReply('되돌려줘', { hasPending: false })).toBe('undo');
  });

  it('Korean particles follow the final syllable', () => {
    expect(withTopicJosa('미국 여행')).toBe('미국 여행은');
    expect(withObjectJosa('미국 여행')).toBe('미국 여행을');
    expect(withTopicJosa('OPIC')).toBe('OPIC은');
    expect(withObjectJosa('바다')).toBe('바다를');
  });

  it('planApplyOutcome rejects stale, decided and empty changes', () => {
    const plan = { anchor_lesson_index: 0, anchor_completed_calls: 0, lessons_per_call: 1 as const };
    const live = { index: 3, lesson_count: 30, completed_calls: 3, lessons_per_call: 1 as const };
    const before = { anchor_lesson_index: 3, anchor_completed_calls: 3, lessons_per_call: 1 as const };
    const ok = planApplyOutcome({ change: { intent: 'set_lesson', status: 'proposed', before, after: { ...before, anchor_lesson_index: 7 } }, plan, live });
    expect(ok.patch).toEqual({ anchor_lesson_index: 7, anchor_completed_calls: 3, lessons_per_call: 1 });
    expect(ok.before).toEqual(plan);
    const reason = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof PlanChangeApplyError ? e.reason : 'other';
      }
      return 'none';
    };
    expect(reason(() => planApplyOutcome({ change: { intent: 'set_lesson', status: 'proposed', before: { ...before, anchor_lesson_index: 2 }, after: { anchor_lesson_index: 7 } }, plan, live }))).toBe('stale');
    expect(reason(() => planApplyOutcome({ change: { intent: 'set_lesson', status: 'approved', before, after: { anchor_lesson_index: 7 } }, plan, live }))).toBe('not_pending');
    expect(reason(() => planApplyOutcome({ change: { intent: 'set_lesson', status: 'proposed', before, after: { anchor_lesson_index: 99 } }, plan, live }))).toBe('empty');
  });
});
