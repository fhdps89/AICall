import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, CurriculumId, KstDate } from '../../../shared/types/common.js';
import type { PrepareCallResponse } from '../../../shared/types/api.js';
import type { Account, CallSession, CallStatus, CurriculumFile, EndReason, Mistake } from '../../../shared/types/entities.js';
import { CALL_WS_CLOSE, type ClientWsEvent } from '../../../shared/types/ws.js';
import type { Clock } from '../../adapters/clock.js';
import type { Llm } from '../../adapters/llm.js';
import type { BuiltInstruction, LiveEngine, LiveEvent, LiveStreamHandle } from '../../adapters/liveEngine.js';
import { CALL_REMAINING_NOTICE_SEC } from '../../config/caps.js';
import type { EffectiveLesson } from '../../domain/coach/effectiveLessons.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import { assertTransition, InvalidTransitionError } from '../../domain/stateMachines.js';
import { raiseOpsAlert } from '../../internal/opsAlerts.js';
import { assertOwnedKeys, txCreateValidated, txUpdateValidated, type Db, type DbTransaction } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { CallSessionSchema, PlanSchema, ProgressSchema } from '../../lib/schema/index.js';
import { newUlid } from '../../lib/ulid.js';
import { log, type LogOptions } from '../../logger.js';
import { assertConsent, hasConsent } from '../account/consent.js';
import { loadAccount } from '../account/load.js';
import { planDocPath } from '../plan/defaults.js';
import { progressDocPath } from '../review/progressDefaults.js';
import {
  CallLimitTracker,
  canStartCall,
  dailyCallLimitSec,
  readUsage,
  remainingCallSec,
  txIncrementCallUsage,
  txReadUsage,
} from './dailyLimit.js';
import { resolveEndTransition, resolveSetupFailure, usageDelta } from './endMapping.js';
import { callSecCapReached, callStartsCapReached, CallStartError, maintenanceMode, type CallError } from './errors.js';
import { capBucketOf } from '../caps/buckets.js';
import { noteCap429 } from '../caps/cap429.js';
import { callStartCap, type CapCode } from '../caps/limits.js';
import type { AudioBufferStore, CallAudioBuffer } from './audioBuffer.js';
import { HeartbeatTracker, writeHeartbeat } from './heartbeat.js';
import { buildInstruction, type InstructionLesson } from './instructionBuilder.js';
import { buildNudgeText, buildWrapUpText, NudgeSchedule } from './nudgeSchedule.js';
import { callDocPath, SYSTEM_STATE_MAIN_PATH } from './paths.js';
import { PrepareCache, lessonContentHash, prepareCacheKey, retrievalTargetsHash, type PrepareKeyParts, type PrepareLookup } from './prepareCache.js';
import { loadRetrievalTargets, loadTargetsByIds } from './retrievalTargets.js';

/**
 * CallModule 본체(S2-2). 통화 한 건의 수명:
 *   POST /api/calls/prepare(API-09, S5-2): 동의 → 하루 상한(429, 쓰기 0) → 지시서 사전 조립(countTokens) → 메모리 캐시(10분, `prepareCache.ts`)
 *   POST /api/calls(API-10): 동의 → 유지보수(503) → 하루 상한(429 `CAP_CALL_SEC`·`CAP_CALL_STARTS`, 건수는 `cap_429_count`) → 대상 선택 → 지시서 → `created` 문서 + `call_starts` +1 (쓰기 2)
 *   WS init(API-11): 소유·상태·동의·상한 재확인 → `connecting`(쓰기 1) → 엔진 연결 → `live`(쓰기 1, 첫 하트비트 포함)
 *   통화 중: 받은 프레임·이벤트 시각으로 하트비트·인출 유도·마무리 유도·상한 종료를 판정(타이머 없음)
 *   종료: 사유 → 상태(§3.2)·상한 차감/보상을 트랜잭션 하나로(쓰기 2: 통화 + usage_daily)
 * 엔진 연결은 동의·상한·소유 확인을 모두 통과한 뒤에만 한다.
 */

// CallModule 소유 필드(§2.4). 복기 필드는 ReviewModule 몫이라 여기서 쓰지 않는다.
const CALL_OWNED_FIELDS = [
  'call_id', 'uid', 'account_kind', 'curriculum_id', 'engine_name', 'instruction_hash', 'instruction_tokens',
  'status', 'end_reason', 'started_at', 'ended_at', 'last_heartbeat_at', 'duration_sec', 't_first_audio_ms',
  'retrieval_targets', 'live_cost_usd', 'created_at',
] as const;

/** POST와 init 사이에 지시서를 들고 있는 시간. 넘으면 버리고 init 때 다시 만든다(어차피 `reviews/run`이 60초 뒤 `failed`로 닫는다). */
const PREPARED_TTL_MS = 10 * 60 * 1000;

export interface CallDeps {
  db: Db;
  clock: Clock;
  llm: Pick<Llm, 'countTokens'>;
  /** 통화 한 건당 새 엔진(§3.4: 엔진 하나 = 통화 하나). */
  createLiveEngine: () => LiveEngine;
  /** `CallSession.engine_name`. 모델 이름은 어댑터(`models.ts`)가 정한다. */
  engineName: string;
  /** 서버 PCM 임시 버퍼(S3-1). 없으면 오디오를 기록하지 않는다(시험·S2 단계 호환). */
  audio?: AudioBufferStore;
  /** 통화가 닫힌 직후 부른다(S3-1: 끊긴 통화는 이때 녹음을 바로 올린다). 기다리지 않는다. */
  onEnded?: (info: { uid: string; callId: string; status: CallStatus | null }) => void;
  sink?: LogOptions['sink'];
}

/** 소켓 쪽 출력. 소켓이 이미 닫혔으면 조용히 무시한다. */
export interface CallChannel {
  sendJson(event: ClientWsEvent): void;
  /** 24kHz 16-bit mono PCM(머리 없음). */
  sendAudio(pcm24k: Uint8Array): void;
  close(code: number, reason: string): void;
}

/** 엔진에 주입한 서버 턴(복기 단계 S3-1이 `system_nudge` 전사 턴으로 저장한다). */
export interface InjectedTurn {
  kind: 'nudge' | 'wrap_up';
  mistake_id: string | null;
  text: string;
  /** `live` 시작 기준 ms. */
  offset_ms: number;
}

/** 지시서 입력(계획·진도·목록·대상)과 그것으로 계산한 prepare 캐시 키. */
interface CallInputs {
  curriculumId: CurriculumId;
  lessons: readonly InstructionLesson[];
  plan: ReturnType<typeof PlanSchema.parse>;
  progress: ReturnType<typeof ProgressSchema.parse>;
  targets: Mistake[];
  parts: PrepareKeyParts;
  key: string;
}

/** API-09 응답(`{instruction_tokens, cache_key}`). */
export type PrepareResult = PrepareCallResponse;

interface PreparedCall {
  uid: string;
  instruction: BuiltInstruction;
  targets: Mistake[];
  preparedMs: number;
}

function logOptions(deps: Pick<CallDeps, 'clock' | 'sink'>): LogOptions {
  return { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
}

/** 통화 시작 상한 코드 → 429 오류. */
function callCapError(code: CapCode): CallError {
  return code === 'CAP_CALL_STARTS' ? callStartsCapReached() : callSecCapReached();
}

function toCurriculumLessons(lessons: readonly EffectiveLesson[]): CurriculumFile {
  return lessons.map(({ index, title_en, goal_en, key_phrases_en }) => ({
    index,
    title_en,
    goal_en,
    key_phrases_en: [...key_phrases_en],
  }));
}

/** 클라이언트가 1000으로 닫으면 사용자 끊기, 그 밖은 네트워크 끊김. */
export function endReasonForClientClose(code: number): EndReason {
  return code === CALL_WS_CLOSE.NORMAL ? 'user_hangup' : 'network_drop';
}

async function txReadStatus(tx: DbTransaction, path: string): Promise<CallStatus | null> {
  const data = await tx.get(path);
  return data === null ? null : (data.status as CallStatus);
}

export class CallService {
  private readonly prepared = new Map<string, PreparedCall>();
  /** API-09 prepare 지시서 캐시(S5-2). uid당 한 건, 10분, 조회 때 시각 비교. */
  readonly prepareCache: PrepareCache;
  /** uid → 진행 중인 통화(이 프로세스). 같은 사용자의 동시 통화를 막아 하루 상한을 지킨다. */
  private readonly active = new Map<string, CallRuntime | 'starting'>();

  constructor(readonly deps: CallDeps) {
    this.prepareCache = new PrepareCache(deps.clock);
  }

  /** 진행 중인 통화(시험용). */
  runtimeFor(uid: string): CallRuntime | undefined {
    const entry = this.active.get(uid);
    return entry instanceof CallRuntime ? entry : undefined;
  }

  /**
   * API-09(S5-2). 홈이 서버 확인(세션·홈)을 마친 뒤 부른다. 지시서를 미리 조립해 메모리 캐시에 둔다. Firestore 쓰기 0.
   * 403(동의 없음)·429(하루 상한, API-10과 같은 판정). 429 건수(`cap_429_count`)는 쓰기 0 계약이라 여기서 세지 않고 API-10에서만 센다.
   * 같은 키가 10분 안에 있으면 `countTokens`를 다시 부르지 않는다.
   */
  async prepareCall(db: Db, account: Account): Promise<PrepareResult> {
    assertConsent(account);
    const now = this.deps.clock.now();
    const cap = callStartCap(capBucketOf(account.kind), await readUsage(db, account.uid, kstDate(now)));
    if (cap !== null) {
      throw callCapError(cap);
    }
    const inputs = await this.loadInputs(db, account.uid, account.active_curriculum, now);
    const found = this.prepareCache.lookup(account.uid, inputs.key);
    let tokens: number;
    if (found.status === 'hit') {
      tokens = found.entry.instruction.tokens;
    } else {
      const instruction = await this.buildFromInputs(inputs);
      this.prepareCache.put(account.uid, {
        key: inputs.key,
        parts: inputs.parts,
        instruction,
        targets: inputs.targets,
        preparedMs: now.getTime(),
      });
      tokens = instruction.tokens;
    }
    log(
      {
        stage: 'call_prepare',
        status: 'ok',
        account_kind: account.kind,
        extra: { cache: found.status, instruction_tok: tokens, next_lesson_index: inputs.parts.next_lesson_index },
      },
      logOptions(this.deps),
    );
    return { instruction_tokens: tokens, cache_key: inputs.key };
  }

  /**
   * API-10. `db`는 요청 계측 Db. 성공하면 `created` 통화 문서와 `call_starts` +1을 한 트랜잭션으로 쓴다.
   * 지시서 해시·토큰(S2-1 InstructionBuilder)과 인출 대상은 이때 통화 문서에 기록한다.
   */
  async createCall(db: Db, account: Account): Promise<{ call_id: string }> {
    assertConsent(account);
    const system = await db.get(SYSTEM_STATE_MAIN_PATH);
    if (system?.maintenance === true) {
      throw maintenanceMode();
    }
    const now = this.deps.clock.now();
    const date = kstDate(now);
    const bucket = capBucketOf(account.kind);
    const capTarget = { uid: account.uid, accountKind: account.kind, date };
    // 지시서(countTokens 호출)를 만들기 전에 한 번 거른다. 확정 판정은 아래 트랜잭션이 다시 한다.
    const precheck = callStartCap(bucket, await readUsage(db, account.uid, date));
    if (precheck !== null) {
      await noteCap429(db, this.deps.clock, { ...capTarget, code: precheck }, this.deps.sink);
      throw callCapError(precheck);
    }

    // S5-2: 최신 계획·진도·대상으로 prepare 키를 다시 계산한다. 같으면 캐시 지시서를 쓰고, 다르거나 만료면 버리고 새로 조립한다.
    const inputs = await this.loadInputs(db, account.uid, account.active_curriculum, now);
    const cached: PrepareLookup = this.prepareCache.lookup(account.uid, inputs.key);
    const targets = inputs.targets;
    const instruction = cached.status === 'hit' ? cached.entry.instruction : await this.buildFromInputs(inputs);
    const callId = newUlid(this.deps.clock);
    const ts = Timestamp.fromDate(now);
    assertTransition('SM-1', null, 'created');
    const session: CallSession = {
      call_id: callId,
      uid: account.uid,
      account_kind: account.kind,
      curriculum_id: account.active_curriculum,
      engine_name: this.deps.engineName,
      instruction_hash: instruction.hash,
      instruction_tokens: instruction.tokens,
      status: 'created',
      end_reason: null,
      started_at: ts,
      ended_at: null,
      last_heartbeat_at: null,
      duration_sec: null,
      t_first_audio_ms: null,
      retrieval_targets: targets.map((target) => target.mistake_id),
      live_cost_usd: 0,
      qualified: null,
      user_turns: null,
      retrieval_missed: false,
      retrieval_results: [],
      review_cost_usd: null,
      cost_usd: null,
      created_at: ts,
    };
    // 같은 순간 두 시작이 와도 트랜잭션 재시도가 카운터를 다시 읽어 9번째는 통과하지 못한다.
    const rejected = await db.runTransaction(async (tx): Promise<CapCode | null> => {
      const usage = await txReadUsage(tx, account.uid, date);
      const cap = callStartCap(bucket, usage);
      if (cap !== null) return cap;
      txCreateValidated(tx, CallSessionSchema, callDocPath(account.uid, callId), session);
      txIncrementCallUsage(tx, usage, { uid: account.uid, date, accountKind: account.kind, now, callStarts: 1 });
      return null;
    });
    if (rejected !== null) {
      await noteCap429(db, this.deps.clock, { ...capTarget, code: rejected }, this.deps.sink);
      throw callCapError(rejected);
    }

    this.rememberPrepared(callId, { uid: account.uid, instruction, targets, preparedMs: now.getTime() });
    log(
      {
        stage: 'call_created',
        status: 'ok',
        call_id: callId,
        account_kind: account.kind,
        extra: { retrieval_targets: targets.length, instruction_tokens: instruction.tokens, prepare_cache: cached.status },
      },
      logOptions(this.deps),
    );
    return { call_id: callId };
  }

  /**
   * API-11 `init`. 세션의 uid가 가진 `created` 통화만 시작한다(남의 것·없는 것은 같은 NOT_FOUND).
   * 동의·상한·소유를 모두 확인한 뒤에만 엔진에 연결한다. 실패하면 `CallStartError`(소켓 닫는 코드)를 던진다.
   */
  async startCall(uid: string, callId: string, channel: CallChannel): Promise<CallRuntime> {
    if (this.active.has(uid)) {
      throw new CallStartError(CALL_WS_CLOSE.CONFLICT, 'call_in_progress');
    }
    this.active.set(uid, 'starting');
    try {
      const runtime = await this.prepareRuntime(uid, callId, channel);
      this.active.set(uid, runtime);
      await runtime.launch();
      return runtime;
    } catch (error) {
      if (this.active.get(uid) === 'starting') {
        this.active.delete(uid);
      }
      throw error;
    }
  }

  /** 런타임이 끝나면 부른다. */
  release(uid: string, runtime: CallRuntime): void {
    if (this.active.get(uid) === runtime) {
      this.active.delete(uid);
    }
  }

  private async prepareRuntime(uid: string, callId: string, channel: CallChannel): Promise<CallRuntime> {
    const db = this.deps.db;
    const account = await loadAccount(db, uid);
    if (account === null || account.status === 'disabled' || !hasConsent(account)) {
      throw new CallStartError(CALL_WS_CLOSE.FORBIDDEN, 'forbidden');
    }
    const path = callDocPath(uid, callId);
    const data = await db.get(path);
    if (data === null) {
      throw new CallStartError(CALL_WS_CLOSE.NOT_FOUND, 'call_not_found');
    }
    const call = CallSessionSchema.parse(data) as CallSession;
    if (call.uid !== uid) {
      throw new CallStartError(CALL_WS_CLOSE.NOT_FOUND, 'call_not_found');
    }
    if (call.status !== 'created') {
      throw new CallStartError(CALL_WS_CLOSE.CONFLICT, 'call_already_started');
    }

    // 자정을 걸친 통화도 started_at 날짜의 상한을 쓴다.
    const startedAt = call.started_at.toDate();
    const callDate = kstDate(startedAt);
    const remaining = remainingCallSec(dailyCallLimitSec(call.account_kind), await readUsage(db, uid, callDate));
    if (!canStartCall(remaining)) {
      await failSetup(db, this.deps.clock, uid, callId);
      throw new CallStartError(CALL_WS_CLOSE.LIMIT, 'daily_limit');
    }

    let prepared = this.takePrepared(callId, uid);
    if (!prepared) {
      // POST 뒤 서버가 다시 떴다. 기록해 둔 대상으로 지시서를 다시 만든다(같은 입력이면 같은 해시).
      const targets = await loadTargetsByIds(db, uid, call.retrieval_targets);
      const instruction = await this.buildFor(db, uid, call.curriculum_id, targets);
      prepared = { uid, instruction, targets, preparedMs: this.deps.clock.now().getTime() };
    }
    const { instruction, targets } = prepared;

    // created → connecting. 같은 call_id로 두 소켓이 동시에 init해도 트랜잭션 안의 상태 재확인으로 하나만 통과한다.
    try {
      await db.runTransaction(async (tx) => {
        assertTransition('SM-1', await txReadStatus(tx, path), 'connecting');
        const patch: Partial<CallSession> = { status: 'connecting' };
        if (instruction.hash !== call.instruction_hash || instruction.tokens !== call.instruction_tokens) {
          patch.instruction_hash = instruction.hash;
          patch.instruction_tokens = instruction.tokens;
        }
        const targetIds = targets.map((target) => target.mistake_id);
        if (targetIds.join(',') !== call.retrieval_targets.join(',')) {
          patch.retrieval_targets = targetIds;
        }
        assertOwnedKeys(patch, CALL_OWNED_FIELDS);
        txUpdateValidated(tx, CallSessionSchema, path, patch);
      });
    } catch (error) {
      if (error instanceof InvalidTransitionError) {
        throw new CallStartError(CALL_WS_CLOSE.CONFLICT, 'call_already_started');
      }
      throw error;
    }

    return new CallRuntime({
      service: this,
      uid,
      callId,
      accountKind: call.account_kind,
      curriculumId: call.curriculum_id,
      startedAt,
      callDate,
      remainingAtStartSec: remaining,
      instruction,
      targets,
      channel,
    });
  }

  /** 통화 지시서 입력을 읽고(계획·진도 각 1, 대상 질의) prepare 캐시 키를 계산한다. 쓰기 0. */
  private async loadInputs(db: Pick<Db, 'get' | 'list'>, uid: string, curriculumId: CurriculumId, now: Date): Promise<CallInputs> {
    const [planDoc, progressDoc, targets] = await Promise.all([
      db.get(planDocPath(uid, curriculumId)),
      db.get(progressDocPath(uid, curriculumId)),
      loadRetrievalTargets(db, uid, now),
    ]);
    const plan = PlanSchema.parse(planDoc);
    const progress = ProgressSchema.parse(progressDoc);
    const eff = nextEffectiveLesson(plan, progress, loadCurriculum(curriculumId));
    const lessons = toCurriculumLessons(eff.lessons);
    const parts: PrepareKeyParts = {
      curriculum_id: curriculumId,
      next_lesson_index: eff.index,
      lesson_completed: eff.completed,
      lesson_count: lessons.length,
      lesson_hash: lessonContentHash(eff.lesson),
      anchor_lesson_index: plan.anchor_lesson_index,
      anchor_completed_calls: plan.anchor_completed_calls,
      lessons_per_call: plan.lessons_per_call,
      completed_calls: progress.completed_calls,
      targets_hash: retrievalTargetsHash(targets),
    };
    return { curriculumId, lessons, plan, progress, targets, parts, key: prepareCacheKey(parts) };
  }

  private buildFromInputs(inputs: Pick<CallInputs, 'lessons' | 'plan' | 'progress' | 'targets'>): Promise<BuiltInstruction> {
    return buildInstruction(
      {
        lessons: inputs.lessons,
        plan: inputs.plan,
        progress: inputs.progress,
        retrieval_goals: inputs.targets.map((target) => ({ mistake_id: target.mistake_id, target_phrase_en: target.natural_phrase })),
      },
      { llm: this.deps.llm },
    );
  }

  private async buildFor(db: Pick<Db, 'get'>, uid: string, curriculumId: CurriculumId, targets: Mistake[]): Promise<BuiltInstruction> {
    const [planDoc, progressDoc] = await Promise.all([db.get(planDocPath(uid, curriculumId)), db.get(progressDocPath(uid, curriculumId))]);
    const plan = PlanSchema.parse(planDoc);
    const progress = ProgressSchema.parse(progressDoc);
    const eff = nextEffectiveLesson(plan, progress, loadCurriculum(curriculumId));
    return this.buildFromInputs({ lessons: toCurriculumLessons(eff.lessons), plan, progress, targets });
  }

  private rememberPrepared(callId: string, prepared: PreparedCall): void {
    for (const [id, entry] of this.prepared) {
      if (prepared.preparedMs - entry.preparedMs > PREPARED_TTL_MS) {
        this.prepared.delete(id);
      }
    }
    this.prepared.set(callId, prepared);
  }

  private takePrepared(callId: string, uid: string): PreparedCall | undefined {
    const entry = this.prepared.get(callId);
    this.prepared.delete(callId);
    if (!entry || entry.uid !== uid || this.deps.clock.now().getTime() - entry.preparedMs > PREPARED_TTL_MS) {
      return undefined;
    }
    return entry;
  }
}

/** `created`/`connecting` → `failed`(상한 차감 없음). 이미 다른 상태면 아무것도 하지 않는다. */
async function failSetup(db: Db, clock: Clock, uid: string, callId: string): Promise<void> {
  const path = callDocPath(uid, callId);
  try {
    await db.runTransaction(async (tx) => {
      const status = await txReadStatus(tx, path);
      if (status === null) return;
      resolveSetupFailure(status);
      txUpdateValidated(tx, CallSessionSchema, path, { status: 'failed', ended_at: Timestamp.fromDate(clock.now()) });
    });
  } catch (error) {
    if (!(error instanceof InvalidTransitionError)) throw error;
  }
}

interface RuntimeInit {
  service: CallService;
  uid: string;
  callId: string;
  accountKind: AccountKind;
  curriculumId: CurriculumId;
  startedAt: Date;
  callDate: KstDate;
  remainingAtStartSec: number;
  instruction: BuiltInstruction;
  targets: readonly Mistake[];
  channel: CallChannel;
}

interface PendingInjection {
  kind: 'nudge' | 'wrap_up';
  mistake_id: string | null;
  text: string;
}

/**
 * 통화 한 건의 진행. 모든 판정·쓰기는 직렬 큐(`tail`)에서 차례로 돈다. 시각은 프레임·이벤트를 받은 순간의 `Clock` 값이다.
 * 오디오 전달(사용자 → 엔진, 엔진 → 사용자)은 큐를 기다리지 않는다.
 */
export class CallRuntime {
  readonly uid: string;
  readonly callId: string;
  /** 주입에 성공한 서버 턴. */
  readonly injected: InjectedTurn[] = [];
  private readonly init: RuntimeInit;
  private readonly deps: CallDeps;
  private readonly limit: CallLimitTracker;
  private readonly schedule: NudgeSchedule;
  private readonly pending: PendingInjection[] = [];
  private readonly preReadyAudio: Uint8Array[] = [];
  private phase: 'connecting' | 'live' | 'ended' = 'connecting';
  private engine: LiveEngine | null = null;
  private handle: LiveStreamHandle | null = null;
  private heartbeat: HeartbeatTracker | null = null;
  private buffer: CallAudioBuffer | null = null;
  private liveStartMs = 0;
  private firstAudioMs: number | null = null;
  private lastRemainingNoticeMs = 0;
  private wrapUpQueued = false;
  private clientCloseCode: number | null = null;
  private endedStatus: CallStatus | null = null;
  private tail: Promise<void> = Promise.resolve();

  constructor(init: RuntimeInit) {
    this.init = init;
    this.deps = init.service.deps;
    this.uid = init.uid;
    this.callId = init.callId;
    this.limit = new CallLimitTracker(init.remainingAtStartSec);
    this.schedule = new NudgeSchedule(init.targets.length);
  }

  /**
   * `t_first_audio_ms`(E-09): 통화 발급(API-10 `started_at`, 버튼을 누른 직후 서버가 받은 시각)부터 첫 AI 음성을 클라이언트로 보낸 시각까지.
   * 첫 음성 전에 끝난 통화는 null을 쓴다(종료 트랜잭션이 늘 이 필드를 쓴다).
   */
  private firstAudioMsValue(): number | null {
    return this.firstAudioMs === null ? null : Math.max(0, this.firstAudioMs - this.init.startedAt.getTime());
  }

  get status(): 'connecting' | 'live' | 'ended' {
    return this.phase;
  }

  /** 종료 후 문서에 쓴 상태(전이가 거부됐으면 null). */
  get finalStatus(): CallStatus | null {
    return this.endedStatus;
  }

  /** 큐에 쌓인 판정·쓰기가 모두 끝날 때까지 기다린다(시험과 종료용). */
  async settled(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.tail;
      await current;
    } while (current !== this.tail);
  }

  /** 엔진 연결 → `live`. 실패하면 `failed`로 닫고 `CallStartError`를 던진다. */
  launch(): Promise<void> {
    const run = this.launchInner();
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** 사용자 오디오 한 프레임(16kHz PCM). */
  onClientAudio(seq: number, pcm16k: Uint8Array): void {
    if (this.phase !== 'live' || !this.handle) {
      return;
    }
    this.handle.sendAudio(pcm16k, seq);
    const now = this.deps.clock.now();
    this.buffer?.appendUser(seq, pcm16k, now.getTime());
    this.enqueue(() => this.tick(now));
  }

  /** 클라이언트 소켓이 닫혔다. */
  onClientClose(code: number): void {
    if (this.clientCloseCode !== null) return;
    this.clientCloseCode = code;
    if (this.phase === 'live') {
      this.enqueue(() => this.finish(endReasonForClientClose(code)));
    }
    // connecting이면 launch가 끝난 뒤 처리한다.
  }

  /** API-12가 종료를 요청했다(사용자 끊기). 통화 문서가 `ended`로 닫힐 때까지 기다린다. 이미 끝났으면 바로 돌아온다. */
  async requestEnd(reason: EndReason): Promise<void> {
    if (this.phase === 'live') {
      this.enqueue(() => this.finish(reason));
    }
    await this.settled();
  }

  // --- 내부 ---

  private enqueue(task: () => Promise<void>): void {
    this.tail = this.tail.then(task).catch((error: unknown) => {
      log(
        { stage: 'call_runtime', status: 'error', call_id: this.callId, extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
        logOptions(this.deps),
      );
    });
  }

  private async launchInner(): Promise<void> {
    const { db, clock } = this.deps;
    const path = callDocPath(this.uid, this.callId);
    const engine = this.deps.createLiveEngine();
    this.engine = engine;
    engine.onEvent((event) => this.onEngineEvent(event));
    try {
      this.handle = await engine.start(
        { call_id: this.callId, account_kind: this.init.accountKind, curriculum_id: this.init.curriculumId },
        this.init.instruction,
      );
    } catch {
      this.phase = 'ended';
      await failSetup(db, clock, this.uid, this.callId);
      this.init.service.release(this.uid, this);
      log({ stage: 'call_connect', status: 'error', call_id: this.callId, account_kind: this.init.accountKind }, logOptions(this.deps));
      throw new CallStartError(CALL_WS_CLOSE.ENGINE_UNAVAILABLE, 'engine_unavailable');
    }

    const now = clock.now();
    try {
      await db.runTransaction(async (tx) => {
        assertTransition('SM-1', await txReadStatus(tx, path), 'live');
        const patch = { status: 'live' as const, last_heartbeat_at: Timestamp.fromDate(now) };
        assertOwnedKeys(patch, CALL_OWNED_FIELDS);
        txUpdateValidated(tx, CallSessionSchema, path, patch);
      });
    } catch (error) {
      // reviews/run이 먼저 닫았거나 저장에 실패했다. 엔진을 내리고 init을 거절한다.
      this.phase = 'ended';
      await engine.end('engine_error').catch(() => undefined);
      this.init.service.release(this.uid, this);
      throw error instanceof InvalidTransitionError ? new CallStartError(CALL_WS_CLOSE.CONFLICT, 'call_closed') : error;
    }

    if (this.deps.audio) {
      this.buffer = this.deps.audio.forCall(this.callId);
      void this.buffer
        .writeMeta({ started_at_ms: this.init.startedAt.getTime(), live_start_ms: now.getTime() })
        .catch(() => undefined);
    }
    this.phase = 'live';
    this.liveStartMs = now.getTime();
    this.heartbeat = new HeartbeatTracker(this.liveStartMs);
    this.lastRemainingNoticeMs = this.liveStartMs;
    this.init.channel.sendJson({ type: 'ready' });
    this.init.channel.sendJson({ type: 'remaining_sec', value: Math.ceil(this.limit.remainingAt(0)) });
    for (const pcm of this.preReadyAudio.splice(0)) {
      this.forwardAudio(pcm, now);
    }
    log({ stage: 'call_live', status: 'ok', call_id: this.callId, account_kind: this.init.accountKind }, logOptions(this.deps));
    if (this.clientCloseCode !== null) {
      const code = this.clientCloseCode;
      this.enqueue(() => this.finish(endReasonForClientClose(code)));
    } else {
      // 남은 상한이 이미 60초 이하면 첫 프레임을 기다리지 않고 바로 마무리 유도를 넣는다.
      this.enqueue(() => this.tick(now));
    }
  }

  private onEngineEvent(event: LiveEvent): void {
    if (this.phase === 'ended') return;
    const now = this.deps.clock.now();
    switch (event.type) {
      case 'audio':
        if (this.phase === 'connecting') {
          this.preReadyAudio.push(event.pcm24k);
        } else {
          this.forwardAudio(event.pcm24k, now);
          this.enqueue(() => this.tick(now));
        }
        break;
      case 'turn_complete':
        this.init.channel.sendJson({ type: 'turn_complete' });
        this.enqueue(() => this.tick(now));
        break;
      case 'resumed':
        this.init.channel.sendJson({ type: 'resumed' });
        // 재연결 중 때가 된 유도는 여기서 주입한다.
        this.enqueue(async () => {
          await this.flushPending(now);
          await this.tick(now);
        });
        break;
      case 'error':
        this.enqueue(() => this.finish(event.code));
        break;
      case 'live_transcript':
        // 클라이언트로 보내지 않는다(v1.1 복구). 서버 버퍼에만 적는다: 복기가 AI 턴과 STT 실패 폴백 전사로 쓴다.
        this.buffer?.appendLive({ kind: 'live', speaker: event.speaker, text: event.text, offset_ms: event.offset_ms });
        break;
      default:
        // usage는 클라이언트로 보내지 않는다.
        break;
    }
  }

  private forwardAudio(pcm24k: Uint8Array, now: Date): void {
    if (this.firstAudioMs === null) {
      this.firstAudioMs = now.getTime();
      // S5-2 계측 훅: 통화 문서는 종료 트랜잭션에서 한 번만 쓴다(쓰기 추가 없음). 값은 로그로도 바로 남긴다.
      log(
        {
          stage: 'call_first_audio',
          status: 'ok',
          call_id: this.callId,
          account_kind: this.init.accountKind,
          extra: { t_first_audio_ms: this.firstAudioMsValue() },
        },
        logOptions(this.deps),
      );
    }
    this.buffer?.appendAi(pcm24k, now.getTime());
    this.init.channel.sendAudio(pcm24k);
  }

  private async tick(now: Date): Promise<void> {
    if (this.phase !== 'live') return;
    const nowMs = now.getTime();
    if (this.heartbeat?.due(nowMs)) {
      this.heartbeat.mark(nowMs);
      try {
        await writeHeartbeat(this.deps.db, this.uid, this.callId, now);
      } catch (error) {
        log(
          { stage: 'call_heartbeat', status: 'error', call_id: this.callId, extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
          logOptions(this.deps),
        );
      }
    }

    const elapsedSec = Math.max(0, (nowMs - this.liveStartMs) / 1000);
    const action = this.limit.evaluate(elapsedSec);
    if (action === 'limit_reached') {
      await this.finish('limit_reached');
      return;
    }
    if (action === 'wrap_up') {
      // 마무리 유도 뒤에는 새 인출 유도를 넣지 않는다(아직 못 넣은 유도도 버린다).
      this.wrapUpQueued = true;
      this.pending.splice(0, this.pending.length, { kind: 'wrap_up', mistake_id: null, text: buildWrapUpText() });
    }
    for (const index of this.schedule.takeDue(elapsedSec)) {
      const target = this.init.targets[index];
      if (this.wrapUpQueued || !target) continue;
      this.pending.push({
        kind: 'nudge',
        mistake_id: target.mistake_id,
        text: buildNudgeText(
          index,
          {
            mistake_id: target.mistake_id,
            category: target.category,
            lecture_date: target.last_lecture_date,
            natural_phrase: target.natural_phrase,
          },
          this.init.callDate,
        ),
      });
    }
    await this.flushPending(now);

    if (nowMs - this.lastRemainingNoticeMs >= CALL_REMAINING_NOTICE_SEC * 1000) {
      this.lastRemainingNoticeMs = nowMs;
      this.init.channel.sendJson({ type: 'remaining_sec', value: Math.ceil(this.limit.remainingAt(elapsedSec)) });
    }
  }

  /** 밀린 주입을 차례로 넣는다. 엔진이 재연결 중이면(`injectText` 거절) 남겨 두고 `resumed` 뒤에 다시 넣는다. */
  private async flushPending(now: Date): Promise<void> {
    while (this.pending.length > 0 && this.phase === 'live' && this.handle) {
      const item = this.pending[0] as PendingInjection;
      try {
        await this.handle.injectText({ kind: item.kind, text: item.text });
      } catch {
        return;
      }
      this.pending.shift();
      const injected = { ...item, offset_ms: Math.max(0, now.getTime() - this.liveStartMs) };
      this.injected.push(injected);
      this.buffer?.appendLive({ kind: 'injected', inject_kind: injected.kind, mistake_id: injected.mistake_id, text: injected.text, offset_ms: injected.offset_ms });
    }
  }

  /** 종료: 엔진을 내리고 사유 → 상태·상한을 한 트랜잭션으로 쓴 뒤 `ended`를 보내고 소켓을 닫는다. */
  private async finish(reason: EndReason): Promise<void> {
    if (this.phase !== 'live') return;
    this.phase = 'ended';
    const { db, clock } = this.deps;
    const now = clock.now();
    let finalReason = reason;
    let costUsd = 0;
    try {
      const result = await (this.engine as LiveEngine).end(reason);
      finalReason = result.end_reason;
      costUsd = result.cost_usd;
    } catch {
      // 엔진 종료 실패는 통화 기록을 막지 않는다.
    }
    // live → failed는 첫 오디오 전의 치명적 엔진 크래시(engine_error)만. instruction_missing·reconnect_exhausted는 사유 표대로.
    const fatal = finalReason === 'engine_error';
    const durationSec = Math.max(0, Math.round((now.getTime() - this.liveStartMs) / 1000));
    const path = callDocPath(this.uid, this.callId);
    try {
      this.endedStatus = await db.runTransaction(async (tx) => {
        const from = await txReadStatus(tx, path);
        const usage = await txReadUsage(tx, this.uid, this.init.callDate);
        if (from === null) {
          throw new InvalidTransitionError('SM-1', null, 'ended');
        }
        const transition = resolveEndTransition({ from, reason: finalReason, engineFatal: fatal, beforeFirstAudio: this.firstAudioMs === null });
        const patch = {
          status: transition.status,
          end_reason: finalReason,
          ended_at: Timestamp.fromDate(now),
          duration_sec: durationSec,
          t_first_audio_ms: this.firstAudioMsValue(),
          live_cost_usd: costUsd,
        };
        assertOwnedKeys(patch, CALL_OWNED_FIELDS);
        txUpdateValidated(tx, CallSessionSchema, path, patch);
        const delta = usageDelta(durationSec, transition);
        if (delta.used > 0) {
          txIncrementCallUsage(tx, usage, {
            uid: this.uid,
            date: this.init.callDate,
            accountKind: this.init.accountKind,
            now,
            callSecUsed: delta.used,
            callSecRefunded: delta.refunded,
          });
        }
        return transition.status;
      });
    } catch (error) {
      // reviews/run이 먼저 닫았으면 409 전이라 여기서 멈춘다(상한도 다시 쓰지 않는다).
      log(
        {
          stage: 'call_end',
          status: 'error',
          call_id: this.callId,
          extra: { end_reason: finalReason, error_name: error instanceof Error ? error.name : 'unknown' },
        },
        logOptions(this.deps),
      );
    }
    this.deps.onEnded?.({ uid: this.uid, callId: this.callId, status: this.endedStatus });
    this.init.channel.sendJson({ type: 'ended', end_reason: finalReason });
    this.init.channel.close(CALL_WS_CLOSE.NORMAL, 'ended');
    this.init.service.release(this.uid, this);
    if (finalReason === 'instruction_missing') {
      await raiseOpsAlert(db, clock, 'INSTRUCTION_MISSING', this.init.accountKind, 'instruction_missing').catch(() => undefined);
    }
    log(
      {
        stage: 'call_end',
        status: this.endedStatus ?? 'skipped',
        call_id: this.callId,
        account_kind: this.init.accountKind,
        cost_usd: costUsd,
        extra: { end_reason: finalReason, duration_sec: durationSec, nudges: this.injected.length },
      },
      logOptions(this.deps),
    );
  }
}
