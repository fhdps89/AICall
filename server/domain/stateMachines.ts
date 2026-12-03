import type { CallStatus, EndReason, Mistake, MistakeStatus } from '../../shared/types/entities.js';

/**
 * §3.2 상태 머신 3종 정본 전이표. 허용되지 않은 전이는 서버가 409 INVALID_TRANSITION으로 거부한다.
 * `from === null`은 "(없음)", 즉 문서 생성이다.
 */

export type MachineName = 'SM-1' | 'SM-2' | 'SM-3';
export type TransitionActor = 'CallModule' | 'ReviewModule' | 'LectureModule' | 'MediaModule';
export type LectureJobStatus = 'pending' | 'generating' | 'ready' | 'failed';

export interface Transition<S extends string, C> {
  from: S | null;
  to: S;
  actor: TransitionActor;
  /** 스펙의 조건 문구(문서용). */
  condition: string;
  /** 기계가 확인할 수 있는 조건이 있으면 여기서 검사한다. ctx가 없거나 부족하면 거부한다. */
  guard?: (ctx: C | undefined) => boolean;
}

export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION';
  readonly httpStatus = 409;
  constructor(
    readonly machine: MachineName,
    readonly from: string | null,
    readonly to: string,
  ) {
    super(`${machine}: transition ${from ?? '(none)'} -> ${to} is not allowed`);
    this.name = 'InvalidTransitionError';
  }
}

// ---------------------------------------------------------------------------
// SM-1 통화
// ---------------------------------------------------------------------------

export const NORMAL_END_REASONS = ['user_hangup', 'limit_reached'] as const satisfies readonly EndReason[];
export const INTERRUPTED_END_REASONS = [
  'network_drop',
  'server_restart',
  'engine_error',
  'instruction_missing',
  'reconnect_exhausted',
] as const satisfies readonly EndReason[];
// 하루 상한 보상(call_sec_refunded)이 붙는 종료 사유.
const REFUNDED_END_REASONS: readonly EndReason[] = ['server_restart', 'engine_error', 'instruction_missing'];

/** 종료 사유 → 종료 상태. */
export function callStatusForEndReason(reason: EndReason): 'ended' | 'ended_interrupted' {
  return (NORMAL_END_REASONS as readonly EndReason[]).includes(reason) ? 'ended' : 'ended_interrupted';
}

/** 서버 쪽 원인이라 하루 통화 상한을 보상하는 사유. network_drop과 reconnect_exhausted는 보상 없음. */
export function refundsCallSec(reason: EndReason): boolean {
  return REFUNDED_END_REASONS.includes(reason);
}

/** `qualified`: duration_sec >= 180 && status === 'ended'일 때만 true. 예외 없음. */
export function isQualified(call: { duration_sec: number | null; status: CallStatus }): boolean {
  return call.duration_sec !== null && call.duration_sec >= 180 && call.status === 'ended';
}

export interface CallTransitionContext {
  end_reason?: EndReason | null;
  /** live → failed: 첫 오디오 프레임 출력 전의 치명적 엔진 크래시일 때만 true. */
  before_first_audio?: boolean;
}

const hasEndReasonFor =
  (status: 'ended' | 'ended_interrupted') =>
  (ctx: CallTransitionContext | undefined): boolean =>
    ctx?.end_reason !== undefined && ctx.end_reason !== null && callStatusForEndReason(ctx.end_reason) === status;

export const CALL_TRANSITIONS: readonly Transition<CallStatus, CallTransitionContext>[] = [
  { from: null, to: 'created', actor: 'CallModule', condition: 'POST /api/calls가 call_id 발급' },
  { from: 'created', to: 'connecting', actor: 'CallModule', condition: '동의·상한·소유 확인 뒤 엔진 어댑터 연결 시작' },
  { from: 'created', to: 'failed', actor: 'CallModule', condition: '60초 초과 등(고착은 reviews/run)' },
  { from: 'connecting', to: 'live', actor: 'CallModule', condition: '첫 오디오 스트림 준비 완료' },
  {
    from: 'connecting',
    to: 'failed',
    actor: 'CallModule',
    condition: '연결 실패, 60초 초과, 첫 턴 지시서 수신 검증 실패(상한 차감 없음)',
  },
  {
    from: 'live',
    to: 'ended',
    actor: 'CallModule',
    condition: 'end_reason = user_hangup | limit_reached',
    guard: hasEndReasonFor('ended'),
  },
  {
    from: 'live',
    to: 'ended_interrupted',
    actor: 'CallModule',
    condition: 'end_reason = network_drop | server_restart | engine_error | instruction_missing | reconnect_exhausted',
    guard: hasEndReasonFor('ended_interrupted'),
  },
  {
    from: 'live',
    to: 'failed',
    actor: 'CallModule',
    condition: '첫 오디오 프레임 출력 전 치명적 엔진 크래시 한정',
    guard: (ctx) => ctx?.before_first_audio === true,
  },
  { from: 'ended', to: 'reviewed', actor: 'ReviewModule', condition: '복기 원자 커밋' },
  {
    from: 'ended_interrupted',
    to: 'reviewed',
    actor: 'ReviewModule',
    condition: '복기 원자 커밋(자료 없으면 실수 0건, qualified=false)',
  },
];

// ---------------------------------------------------------------------------
// SM-2 실수
// ---------------------------------------------------------------------------

export interface MistakeTransitionContext {
  /** due_lecture → due_call: 강의에 들어간 실수의 출처. */
  origin?: Mistake['origin'];
  /** 재시험·재발 판정이 일어난 통화의 qualified. 정상 통화(true)에서만 상태가 바뀐다. */
  qualified?: boolean | null;
  /** due_call → due_call: unaided_retry 플래그 전후 값. false → true 뒤집기만 허용. */
  unaided_retry_before?: boolean;
  unaided_retry_after?: boolean;
}

const fromNormalCall = (ctx: MistakeTransitionContext | undefined): boolean => ctx?.qualified === true;

export const MISTAKE_TRANSITIONS: readonly Transition<MistakeStatus, MistakeTransitionContext>[] = [
  { from: null, to: 'due_lecture', actor: 'ReviewModule', condition: '복기에서 신규 추출(복기 1회당 최대 5개, 중요도 순)' },
  {
    from: 'due_lecture',
    to: 'due_call',
    actor: 'LectureModule',
    condition: 'origin=normal_call 실수가 들어간 강의의 ready 커밋 트랜잭션 안',
    guard: (ctx) => ctx?.origin === 'normal_call',
  },
  { from: 'due_lecture', to: 'dismissed', actor: 'ReviewModule', condition: '사용자 오탐 제외' },
  {
    from: 'due_call',
    to: 'graduated',
    actor: 'ReviewModule',
    condition: '정상 통화(qualified=true)에서 1단계 self_correct + 졸업 검증 전부 통과',
    guard: fromNormalCall,
  },
  {
    from: 'due_call',
    to: 'due_call',
    actor: 'ReviewModule',
    condition: '정상 통화에서 2단계 뒤 맞힘(hinted_correct), unaided_retry가 false였을 때 true로 뒤집기',
    guard: (ctx) => ctx?.qualified === true && ctx.unaided_retry_before === false && ctx.unaided_retry_after === true,
  },
  {
    from: 'due_call',
    to: 'due_lecture',
    actor: 'ReviewModule',
    condition: '정상 통화에서 실패, 또는 unaided_retry=true 항목이 다시 2단계가 필요했거나 못 맞힘',
    guard: fromNormalCall,
  },
  { from: 'due_call', to: 'dismissed', actor: 'ReviewModule', condition: '사용자 오탐 제외' },
  {
    from: 'graduated',
    to: 'due_lecture',
    actor: 'ReviewModule',
    condition: '졸업 뒤 정상 통화에서 재발',
    guard: fromNormalCall,
  },
  { from: 'graduated', to: 'dismissed', actor: 'ReviewModule', condition: '사용자 오탐 제외' },
  // dismissed는 종료 상태라 나가는 전이가 없다.
];

// ---------------------------------------------------------------------------
// SM-3 아침 강의 잡
// ---------------------------------------------------------------------------

export const LECTURE_JOB_FAILURE_REASONS = [
  'stage_attempts_exhausted',
  'upload_attempts_exhausted',
  'AUDIO_TOO_LARGE',
  'TTS_FAILED_CAP',
] as const;

export interface LectureJobTransitionContext {
  /** (없음) → pending: 04:00 실행 시점 스냅샷의 status=due_lecture && origin=normal_call 건수. */
  due_normal_call_count?: number;
  /** pending → generating, generating → generating: lease_epoch는 단조 증가. */
  lease_epoch_before?: number;
  lease_epoch_after?: number;
  /** ready/failed → generating: 수동 재생성. ready에서는 kstDate(now) 당일만(same_day). */
  trigger?: 'auto' | 'manual_regen';
  same_day?: boolean;
  /** ready → generating: 수동 재생성은 항상 2번째 시도(attempt_no=2). */
  attempt_no?: number;
  /** generating → failed 사유. */
  failure_reason?: (typeof LECTURE_JOB_FAILURE_REASONS)[number];
}

const leaseEpochIncreased = (ctx: LectureJobTransitionContext | undefined): boolean =>
  ctx?.lease_epoch_before !== undefined &&
  ctx.lease_epoch_after !== undefined &&
  ctx.lease_epoch_after > ctx.lease_epoch_before;

export const LECTURE_JOB_TRANSITIONS: readonly Transition<LectureJobStatus, LectureJobTransitionContext>[] = [
  {
    from: null,
    to: 'pending',
    actor: 'LectureModule',
    condition: '04:00 실행 시 status=due_lecture && origin=normal_call ≥ 1건(0건이면 미생성)',
    guard: (ctx) => ctx?.due_normal_call_count !== undefined && ctx.due_normal_call_count >= 1,
  },
  {
    from: 'pending',
    to: 'generating',
    actor: 'LectureModule',
    condition: '트랜잭션으로 lease_until(지금+150초)·lease_epoch(단조 증가) 획득',
    guard: leaseEpochIncreased,
  },
  {
    from: 'generating',
    to: 'generating',
    actor: 'LectureModule',
    condition: '리스 150초 미갱신 시 다른 실행자가 lease_epoch를 올려 인수',
    guard: leaseEpochIncreased,
  },
  {
    from: 'generating',
    to: 'ready',
    actor: 'LectureModule',
    condition: '대본·퀴즈 저장, 192k mp3 드라이브 업로드·검증 완료 뒤 ready 커밋 1회(MediaModule 함수 호출 포함)',
  },
  {
    from: 'generating',
    to: 'failed',
    actor: 'LectureModule',
    condition: 'stage_attempts 3회 소진, upload_attempts 15회 소진, AUDIO_TOO_LARGE, TTS_FAILED_CAP',
    guard: (ctx) => ctx?.failure_reason !== undefined && LECTURE_JOB_FAILURE_REASONS.includes(ctx.failure_reason),
  },
  {
    from: 'ready',
    to: 'generating',
    actor: 'LectureModule',
    condition: '수동 재생성(trigger=manual_regen, attempt_no=2), kstDate(now) 당일만',
    guard: (ctx) => ctx?.trigger === 'manual_regen' && ctx.same_day === true && ctx.attempt_no === 2,
  },
  {
    from: 'failed',
    to: 'generating',
    actor: 'LectureModule',
    condition: '수동',
    guard: (ctx) => ctx?.trigger === 'manual_regen',
  },
];

// ---------------------------------------------------------------------------
// 전이 검사
// ---------------------------------------------------------------------------

interface MachineTypes {
  'SM-1': { state: CallStatus; ctx: CallTransitionContext };
  'SM-2': { state: MistakeStatus; ctx: MistakeTransitionContext };
  'SM-3': { state: LectureJobStatus; ctx: LectureJobTransitionContext };
}

export const TRANSITIONS: { [M in MachineName]: readonly Transition<MachineTypes[M]['state'], MachineTypes[M]['ctx']>[] } = {
  'SM-1': CALL_TRANSITIONS,
  'SM-2': MISTAKE_TRANSITIONS,
  'SM-3': LECTURE_JOB_TRANSITIONS,
};

/**
 * 전이표에 있고 조건(guard)을 통과하면 해당 전이를 돌려주고, 아니면 InvalidTransitionError(409)를 던진다.
 * 조건이 붙은 전이는 ctx 없이 부르면 거부된다.
 */
export function assertTransition<M extends MachineName>(
  machine: M,
  from: MachineTypes[M]['state'] | null,
  to: MachineTypes[M]['state'],
  ctx?: MachineTypes[M]['ctx'],
): Transition<MachineTypes[M]['state'], MachineTypes[M]['ctx']> {
  const table: readonly Transition<MachineTypes[M]['state'], MachineTypes[M]['ctx']>[] = TRANSITIONS[machine];
  const match = table.find((transition) => transition.from === from && transition.to === to);
  if (!match || (match.guard !== undefined && !match.guard(ctx))) {
    throw new InvalidTransitionError(machine, from, to);
  }
  return match;
}
