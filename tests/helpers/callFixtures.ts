import { Timestamp } from 'firebase-admin/firestore';
import { CONSENT_VERSION } from '../../server/config/consent.js';
import { createValidated, setValidated } from '../../server/lib/firestore.js';
import { kstDate } from '../../server/lib/kstDate.js';
import { CallSessionSchema, MistakeSchema, PlanSchema, ProgressSchema, UsageDailySchema } from '../../server/lib/schema/index.js';
import { newUlid } from '../../server/lib/ulid.js';
import type { CallChannel } from '../../server/modules/call/callService.js';
import { callDocPath, usageDailyDocPath } from '../../server/modules/call/paths.js';
import { lectureDocPath } from '../../server/modules/media/paths.js';
import { createDefaultPlan, planDocPath } from '../../server/modules/plan/defaults.js';
import { createEmptyProgress, progressDocPath } from '../../server/modules/review/progressDefaults.js';
import type { AccountKind, KstDate } from '../../shared/types/common.js';
import type { Account, CallSession, Mistake, UsageDaily } from '../../shared/types/entities.js';
import type { ClientWsEvent } from '../../shared/types/ws.js';
import type { TestEnv } from './createTestEnv.js';

/** 통화를 걸 수 있는 계정(녹음 동의 + 목록·진도 문서). */
export async function seedCallReadyAccount(env: TestEnv, overrides: Partial<Account> = {}): Promise<Account> {
  const account = await env.seedAccount({
    recording_consent_at: Timestamp.fromDate(env.clock.now()),
    recording_consent_version: CONSENT_VERSION,
    ...overrides,
  });
  await setValidated(env.store, PlanSchema, planDocPath(account.uid, account.active_curriculum), createDefaultPlan(account.uid, account.active_curriculum, env.clock));
  await setValidated(
    env.store,
    ProgressSchema,
    progressDocPath(account.uid, account.active_curriculum),
    createEmptyProgress(account.uid, account.active_curriculum, env.clock),
  );
  return account;
}

export async function seedMistake(env: TestEnv, uid: string, overrides: Partial<Mistake> = {}): Promise<Mistake> {
  const now = Timestamp.fromDate(env.clock.now());
  const mistake: Mistake = {
    mistake_id: newUlid(env.clock),
    uid,
    category: 'grammar',
    user_phrase: 'I want check in',
    natural_phrase: "I'd like to check in",
    reason_ko: '정중한 요청 표현',
    origin: 'normal_call',
    status: 'due_call',
    unaided_retry: false,
    repeat_count: 0,
    source_call_id: newUlid(env.clock),
    last_tested_call_id: null,
    last_tested_at: null,
    last_recurred_at: null,
    graduated_at: null,
    last_lecture_date: kstDate(env.clock.now()),
    recent_events: [],
    created_at: now,
    updated_at: now,
    ...overrides,
  };
  await createValidated(env.store, MistakeSchema, `accounts/${uid}/mistakes/${mistake.mistake_id}`, mistake);
  return mistake;
}

/** 강의 문서(대상 선택이 읽는 발송·열람 시각만). 나머지 필드는 강의 단계가 채운다. */
export async function seedLecture(
  env: TestEnv,
  uid: string,
  date: KstDate,
  times: { delivered_at?: Date | null; opened_at?: Date | null },
): Promise<void> {
  await env.store.set(lectureDocPath(uid, date), {
    date,
    delivered_at: times.delivered_at ? Timestamp.fromDate(times.delivered_at) : null,
    opened_at: times.opened_at ? Timestamp.fromDate(times.opened_at) : null,
  });
}

export async function seedUsage(
  env: TestEnv,
  uid: string,
  date: KstDate,
  usage: { used?: number; refunded?: number; starts?: number; kind?: AccountKind },
): Promise<void> {
  const doc: UsageDaily = {
    uid,
    date,
    account_kind: usage.kind ?? 'test',
    call_sec_used: usage.used ?? 0,
    call_sec_refunded: usage.refunded ?? 0,
    call_starts: usage.starts ?? 0,
    lecture_success: 0,
    tts_sec_success: 0,
    tts_sec_failed: 0,
    coach_msgs: 0,
    coach_cost_usd: 0,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
  };
  await setValidated(env.store, UsageDailySchema, usageDailyDocPath(uid, date), doc);
}

/** 통화 문서를 직접 만든다(고착 정리 시험용). */
export async function seedCall(env: TestEnv, uid: string, overrides: Partial<CallSession> = {}): Promise<CallSession> {
  const now = Timestamp.fromDate(env.clock.now());
  const call: CallSession = {
    call_id: newUlid(env.clock),
    uid,
    account_kind: 'test',
    curriculum_id: 'us_travel',
    engine_name: 'mock-live',
    instruction_hash: 'a'.repeat(64),
    instruction_tokens: 100,
    status: 'created',
    end_reason: null,
    started_at: now,
    ended_at: null,
    last_heartbeat_at: null,
    duration_sec: null,
    t_first_audio_ms: null,
    retrieval_targets: [],
    live_cost_usd: 0,
    qualified: null,
    user_turns: null,
    retrieval_missed: false,
    retrieval_results: [],
    review_cost_usd: null,
    cost_usd: null,
    created_at: now,
    ...overrides,
  };
  await createValidated(env.store, CallSessionSchema, callDocPath(uid, call.call_id), call);
  return call;
}

export async function readCall(env: TestEnv, uid: string, callId: string): Promise<CallSession> {
  return CallSessionSchema.parse(await env.store.get(callDocPath(uid, callId))) as CallSession;
}

export async function readUsageDoc(env: TestEnv, uid: string, date: KstDate): Promise<UsageDaily | null> {
  const data = await env.store.get(usageDailyDocPath(uid, date));
  return data === null ? null : (UsageDailySchema.parse(data) as UsageDaily);
}

/** 소켓 대신 쓰는 기록용 채널. */
export class RecordingChannel implements CallChannel {
  readonly events: ClientWsEvent[] = [];
  readonly audio: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;

  sendJson(event: ClientWsEvent): void {
    if (!this.closed) this.events.push(event);
  }

  sendAudio(pcm24k: Uint8Array): void {
    if (!this.closed) this.audio.push(pcm24k);
  }

  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
  }
}

/** 16kHz PCM 프레임(100ms 무음). */
export const SILENT_FRAME = new Uint8Array(3200);

export interface LiveCall {
  callId: string;
  runtime: import('../../server/modules/call/callService.js').CallRuntime;
  engine: import('../../server/adapters/mock/mockLiveEngine.js').MockLiveEngine;
  channel: RecordingChannel;
  /** live가 된 시각(ms). 시계를 움직이지 않으면 시작 시각과 같다. */
  liveStartMs: number;
  /** live 시작 기준 `sec`초 시각에 사용자 프레임 하나를 보내고 판정·쓰기가 끝날 때까지 기다린다. */
  frameAt(sec: number): Promise<void>;
}

/** POST /api/calls와 같은 경로(`createCall`)로 발급하고 init(`startCall`)까지 한 통화. 소켓 대신 기록 채널을 쓴다. */
export async function startLiveCall(env: TestEnv, account: Account, channel: RecordingChannel = new RecordingChannel()): Promise<LiveCall> {
  const { call_id: callId } = await env.calls.createCall(env.store, account);
  const liveStartMs = env.clock.now().getTime();
  const runtime = await env.calls.startCall(account.uid, callId, channel);
  await runtime.settled();
  const engine = env.liveEngines.at(-1);
  if (!engine) throw new Error('no live engine created');
  let seq = 0;
  return {
    callId,
    runtime,
    engine,
    channel,
    liveStartMs,
    async frameAt(sec: number) {
      env.clock.set(liveStartMs + sec * 1000);
      runtime.onClientAudio(seq++, SILENT_FRAME);
      await runtime.settled();
    },
  };
}

/** 엔진에 텍스트로 들어간 것(킥오프·유도·마무리) 전부. 소켓 순서대로 합친다. */
export function injectedTexts(call: LiveCall): string[] {
  return call.engine.sockets.flatMap((socket) => socket.texts);
}

/** 조건이 참이 될 때까지 기다린다(끊긴 통화의 녹음 업로드처럼 기다리지 않고 도는 작업용). */
export async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
