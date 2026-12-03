import { describe, expect, it } from 'vitest';
import {
  CALL_TRANSITIONS,
  INTERRUPTED_END_REASONS,
  InvalidTransitionError,
  LECTURE_JOB_TRANSITIONS,
  MISTAKE_TRANSITIONS,
  NORMAL_END_REASONS,
  assertTransition,
  callStatusForEndReason,
  isQualified,
  refundsCallSec,
  type CallTransitionContext,
  type LectureJobStatus,
  type LectureJobTransitionContext,
  type MistakeTransitionContext,
} from '../../../server/domain/stateMachines.js';
import type { CallStatus, EndReason, MistakeStatus } from '../../../shared/types/entities.js';

const CALL_STATES: CallStatus[] = ['created', 'connecting', 'live', 'ended', 'ended_interrupted', 'failed', 'reviewed'];
const MISTAKE_STATES: MistakeStatus[] = ['due_lecture', 'due_call', 'graduated', 'dismissed'];
const JOB_STATES: LectureJobStatus[] = ['pending', 'generating', 'ready', 'failed'];

function expectInvalid(fn: () => unknown, machine: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(InvalidTransitionError);
  const error = caught as InvalidTransitionError;
  expect(error.code).toBe('INVALID_TRANSITION');
  expect(error.httpStatus).toBe(409);
  expect(error.machine).toBe(machine);
}

// 표에 적힌 전이(§3.2)와 그 전이가 요구하는 ctx.
const CALL_ALLOWED: Array<[CallStatus | null, CallStatus, CallTransitionContext?]> = [
  [null, 'created'],
  ['created', 'connecting'],
  ['created', 'failed'],
  ['connecting', 'live'],
  ['connecting', 'failed'],
  ['live', 'ended', { end_reason: 'user_hangup' }],
  ['live', 'ended', { end_reason: 'limit_reached' }],
  ['live', 'ended_interrupted', { end_reason: 'network_drop' }],
  ['live', 'ended_interrupted', { end_reason: 'server_restart' }],
  ['live', 'ended_interrupted', { end_reason: 'engine_error' }],
  ['live', 'ended_interrupted', { end_reason: 'instruction_missing' }],
  ['live', 'ended_interrupted', { end_reason: 'reconnect_exhausted' }],
  ['live', 'failed', { before_first_audio: true }],
  ['ended', 'reviewed'],
  ['ended_interrupted', 'reviewed'],
];

const MISTAKE_ALLOWED: Array<[MistakeStatus | null, MistakeStatus, MistakeTransitionContext?]> = [
  [null, 'due_lecture'],
  ['due_lecture', 'due_call', { origin: 'normal_call' }],
  ['due_lecture', 'dismissed'],
  ['due_call', 'graduated', { qualified: true }],
  ['due_call', 'due_call', { qualified: true, unaided_retry_before: false, unaided_retry_after: true }],
  ['due_call', 'due_lecture', { qualified: true }],
  ['due_call', 'dismissed'],
  ['graduated', 'due_lecture', { qualified: true }],
  ['graduated', 'dismissed'],
];

const JOB_ALLOWED: Array<[LectureJobStatus | null, LectureJobStatus, LectureJobTransitionContext?]> = [
  [null, 'pending', { due_normal_call_count: 1 }],
  ['pending', 'generating', { lease_epoch_before: 0, lease_epoch_after: 1 }],
  ['generating', 'generating', { lease_epoch_before: 1, lease_epoch_after: 2 }],
  ['generating', 'ready'],
  ['generating', 'failed', { failure_reason: 'stage_attempts_exhausted' }],
  ['generating', 'failed', { failure_reason: 'upload_attempts_exhausted' }],
  ['generating', 'failed', { failure_reason: 'AUDIO_TOO_LARGE' }],
  ['generating', 'failed', { failure_reason: 'TTS_FAILED_CAP' }],
  ['ready', 'generating', { trigger: 'manual_regen', same_day: true, attempt_no: 2 }],
  ['failed', 'generating', { trigger: 'manual_regen' }],
];

function pairs<S extends string>(states: readonly S[]): Array<[S | null, S]> {
  return [null, ...states].flatMap((from) => states.map((to): [S | null, S] => [from, to]));
}

describe('SM-1 call', () => {
  it('allows every transition in the table', () => {
    for (const [from, to, ctx] of CALL_ALLOWED) {
      expect(() => assertTransition('SM-1', from, to, ctx), `${from} -> ${to}`).not.toThrow();
    }
  });

  it('table and test list describe the same transition set (distinct from/to pairs)', () => {
    const key = (from: string | null, to: string): string => `${from}>${to}`;
    expect(new Set(CALL_ALLOWED.map(([from, to]) => key(from, to)))).toEqual(
      new Set(CALL_TRANSITIONS.map((t) => key(t.from, t.to))),
    );
  });

  it('rejects every pair that is not in the table with INVALID_TRANSITION 409', () => {
    const allowed = new Set(CALL_ALLOWED.map(([from, to]) => `${from}>${to}`));
    let rejected = 0;
    for (const [from, to] of pairs(CALL_STATES)) {
      if (!allowed.has(`${from}>${to}`)) {
        rejected += 1;
        expectInvalid(() => assertTransition('SM-1', from, to, { end_reason: 'user_hangup' }), 'SM-1');
      }
    }
    expect(rejected).toBeGreaterThan(30);
  });

  it('rejects named illegal samples', () => {
    expectInvalid(() => assertTransition('SM-1', 'created', 'live'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'ended', 'live'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'reviewed', 'ended'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'failed', 'reviewed'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'reviewed'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', null, 'live'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'live'), 'SM-1');
  });

  it('live → ended needs user_hangup or limit_reached; live → ended_interrupted needs the other five', () => {
    for (const reason of NORMAL_END_REASONS) {
      expect(() => assertTransition('SM-1', 'live', 'ended', { end_reason: reason })).not.toThrow();
      expectInvalid(() => assertTransition('SM-1', 'live', 'ended_interrupted', { end_reason: reason }), 'SM-1');
    }
    for (const reason of INTERRUPTED_END_REASONS) {
      expect(() => assertTransition('SM-1', 'live', 'ended_interrupted', { end_reason: reason })).not.toThrow();
      expectInvalid(() => assertTransition('SM-1', 'live', 'ended', { end_reason: reason }), 'SM-1');
    }
    expectInvalid(() => assertTransition('SM-1', 'live', 'ended'), 'SM-1');
    // live → failed는 첫 오디오 프레임 전 치명적 크래시 플래그가 있을 때만.
    expectInvalid(() => assertTransition('SM-1', 'live', 'failed'), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'failed', {}), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'failed', { before_first_audio: false }), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'failed', { end_reason: 'engine_error' }), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'ended', { end_reason: null }), 'SM-1');
    expectInvalid(() => assertTransition('SM-1', 'live', 'ended_interrupted', {}), 'SM-1');
  });

  it('returns the matched transition with its acting module', () => {
    expect(assertTransition('SM-1', 'ended', 'reviewed').actor).toBe('ReviewModule');
    expect(assertTransition('SM-1', null, 'created').actor).toBe('CallModule');
  });
});

describe('end_reason mapping', () => {
  const ALL: EndReason[] = [...NORMAL_END_REASONS, ...INTERRUPTED_END_REASONS];

  it('maps each end_reason to its call status', () => {
    expect(callStatusForEndReason('user_hangup')).toBe('ended');
    expect(callStatusForEndReason('limit_reached')).toBe('ended');
    for (const reason of ['network_drop', 'server_restart', 'engine_error', 'instruction_missing', 'reconnect_exhausted'] as const) {
      expect(callStatusForEndReason(reason), reason).toBe('ended_interrupted');
    }
    expect(ALL).toHaveLength(7);
  });

  it('refunds the daily call cap only for server_restart, engine_error and instruction_missing', () => {
    const refunded = ALL.filter((reason) => refundsCallSec(reason));
    expect(refunded.sort()).toEqual(['engine_error', 'instruction_missing', 'server_restart']);
    expect(refundsCallSec('network_drop')).toBe(false);
    expect(refundsCallSec('reconnect_exhausted')).toBe(false);
    expect(refundsCallSec('user_hangup')).toBe(false);
    expect(refundsCallSec('limit_reached')).toBe(false);
  });
});

describe('isQualified', () => {
  it('is true only for duration_sec >= 180 and status ended', () => {
    expect(isQualified({ duration_sec: 180, status: 'ended' })).toBe(true);
    expect(isQualified({ duration_sec: 600, status: 'ended' })).toBe(true);
    expect(isQualified({ duration_sec: 179, status: 'ended' })).toBe(false);
    expect(isQualified({ duration_sec: 0, status: 'ended' })).toBe(false);
    expect(isQualified({ duration_sec: null, status: 'ended' })).toBe(false);
  });

  it('has no exceptions for other statuses', () => {
    for (const status of CALL_STATES.filter((s) => s !== 'ended')) {
      expect(isQualified({ duration_sec: 3600, status }), status).toBe(false);
    }
  });
});

describe('SM-2 mistake', () => {
  it('allows every transition in the table', () => {
    for (const [from, to, ctx] of MISTAKE_ALLOWED) {
      expect(() => assertTransition('SM-2', from, to, ctx), `${from} -> ${to}`).not.toThrow();
    }
    expect(MISTAKE_ALLOWED).toHaveLength(MISTAKE_TRANSITIONS.length);
  });

  it('rejects every other pair, including anything out of the terminal dismissed state', () => {
    const allowed = new Set(MISTAKE_ALLOWED.map(([from, to]) => `${from}>${to}`));
    const everyCtx: MistakeTransitionContext = {
      origin: 'normal_call',
      qualified: true,
      unaided_retry_before: false,
      unaided_retry_after: true,
    };
    for (const [from, to] of pairs(MISTAKE_STATES)) {
      if (!allowed.has(`${from}>${to}`)) {
        expectInvalid(() => assertTransition('SM-2', from, to, everyCtx), 'SM-2');
      }
    }
    for (const to of MISTAKE_STATES) {
      expectInvalid(() => assertTransition('SM-2', 'dismissed', to, everyCtx), 'SM-2');
    }
  });

  it('allows due_call → due_call only as the unaided_retry false → true flip', () => {
    const base: MistakeTransitionContext = { qualified: true };
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call'), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call', base), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call', { ...base, unaided_retry_before: true, unaided_retry_after: true }), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call', { ...base, unaided_retry_before: false, unaided_retry_after: false }), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call', { ...base, unaided_retry_before: true, unaided_retry_after: false }), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_call', 'due_call', { unaided_retry_before: false, unaided_retry_after: true }), 'SM-2');
    expect(() => assertTransition('SM-2', 'due_call', 'due_call', { ...base, unaided_retry_before: false, unaided_retry_after: true })).not.toThrow();
  });

  it('keeps due_call state unchanged for non-qualified calls', () => {
    for (const to of ['graduated', 'due_lecture'] as const) {
      expectInvalid(() => assertTransition('SM-2', 'due_call', to, { qualified: false }), 'SM-2');
      expectInvalid(() => assertTransition('SM-2', 'due_call', to, { qualified: null }), 'SM-2');
      expectInvalid(() => assertTransition('SM-2', 'due_call', to), 'SM-2');
    }
    expectInvalid(() => assertTransition('SM-2', 'graduated', 'due_lecture', { qualified: false }), 'SM-2');
  });

  it('only a normal_call mistake moves due_lecture → due_call (LectureModule)', () => {
    expect(assertTransition('SM-2', 'due_lecture', 'due_call', { origin: 'normal_call' }).actor).toBe('LectureModule');
    expectInvalid(() => assertTransition('SM-2', 'due_lecture', 'due_call', { origin: 'interrupted' }), 'SM-2');
    expectInvalid(() => assertTransition('SM-2', 'due_lecture', 'due_call'), 'SM-2');
  });

  it('lets users dismiss from any live state without a call context', () => {
    for (const from of ['due_lecture', 'due_call', 'graduated'] as const) {
      expect(assertTransition('SM-2', from, 'dismissed').actor).toBe('ReviewModule');
    }
  });
});

describe('SM-3 lecture job', () => {
  it('allows every transition in the table', () => {
    for (const [from, to, ctx] of JOB_ALLOWED) {
      expect(() => assertTransition('SM-3', from, to, ctx), `${from} -> ${to}`).not.toThrow();
    }
    const distinct = new Set(JOB_ALLOWED.map(([from, to]) => `${from}>${to}`));
    expect(distinct.size).toBe(LECTURE_JOB_TRANSITIONS.length);
  });

  it('rejects every pair that is not in the table', () => {
    const allowed = new Set(JOB_ALLOWED.map(([from, to]) => `${from}>${to}`));
    const everyCtx: LectureJobTransitionContext = {
      due_normal_call_count: 3,
      lease_epoch_before: 0,
      lease_epoch_after: 1,
      trigger: 'manual_regen',
      same_day: true,
      failure_reason: 'TTS_FAILED_CAP',
    };
    for (const [from, to] of pairs(JOB_STATES)) {
      if (!allowed.has(`${from}>${to}`)) {
        expectInvalid(() => assertTransition('SM-3', from, to, everyCtx), 'SM-3');
      }
    }
  });

  it('creates a pending job only when at least one normal_call mistake is due', () => {
    expectInvalid(() => assertTransition('SM-3', null, 'pending', { due_normal_call_count: 0 }), 'SM-3');
    expectInvalid(() => assertTransition('SM-3', null, 'pending'), 'SM-3');
  });

  it('requires lease_epoch to increase on acquire and on takeover', () => {
    for (const from of ['pending', 'generating'] as const) {
      expectInvalid(() => assertTransition('SM-3', from, 'generating', { lease_epoch_before: 2, lease_epoch_after: 2 }), 'SM-3');
      expectInvalid(() => assertTransition('SM-3', from, 'generating', { lease_epoch_before: 2, lease_epoch_after: 1 }), 'SM-3');
      expectInvalid(() => assertTransition('SM-3', from, 'generating'), 'SM-3');
    }
  });

  it('allows a manual regenerate from ready only on the same KST day, and from failed when manual', () => {
    expectInvalid(() => assertTransition('SM-3', 'ready', 'generating', { trigger: 'manual_regen', same_day: false, attempt_no: 2 }), 'SM-3');
    for (const attempt_no of [undefined, 1, 3]) {
      expectInvalid(
        () => assertTransition('SM-3', 'ready', 'generating', { trigger: 'manual_regen', same_day: true, ...(attempt_no === undefined ? {} : { attempt_no }) }),
        'SM-3',
      );
    }
    expectInvalid(() => assertTransition('SM-3', 'ready', 'generating', { trigger: 'auto', same_day: true }), 'SM-3');
    expectInvalid(() => assertTransition('SM-3', 'failed', 'generating', { trigger: 'auto' }), 'SM-3');
    expectInvalid(() => assertTransition('SM-3', 'failed', 'generating'), 'SM-3');
  });

  it('fails a generating job only for the four listed reasons', () => {
    expectInvalid(() => assertTransition('SM-3', 'generating', 'failed'), 'SM-3');
    expectInvalid(
      () => assertTransition('SM-3', 'generating', 'failed', { failure_reason: 'whatever' as 'TTS_FAILED_CAP' }),
      'SM-3',
    );
  });
});
