import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAILY_CAP_TABLE,
  DAILY_TTS_FAILED_SEC_LIMIT,
  DAILY_TTS_SUCCESS_SEC_LIMIT,
} from '../../../server/config/caps.js';
import { setValidated } from '../../../server/lib/firestore.js';
import { kstAt } from '../../../server/lib/kstDate.js';
import { UsageDailySchema } from '../../../server/lib/schema/index.js';
import { admitCoachMessage } from '../../../server/modules/caps/coach.js';
import { CapExceededError } from '../../../server/modules/caps/errors.js';
import {
  callStartCap,
  coachMessageCap,
  lectureGenerateCap,
  netCallSec,
  remainingCallSecFor,
  ttsFailedCapReached,
  ttsSuccessWouldExceed,
} from '../../../server/modules/caps/limits.js';
import { remainingCallSec } from '../../../server/modules/call/dailyLimit.js';
import { resolveEndTransition, usageDelta } from '../../../server/modules/call/endMapping.js';
import { CallError } from '../../../server/modules/call/errors.js';
import { usageDailyDocPath } from '../../../server/modules/call/paths.js';
import { startRegeneration } from '../../../server/modules/lecture/regenerate.js';
import { txIncrementLectureUsage } from '../../../server/modules/lecture/usage.js';
import type { EndReason, UsageDaily } from '../../../shared/types/entities.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readUsageDoc, seedCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { runReviewsJob } from '../../helpers/endFixtures.js';
import { seedJob } from '../../helpers/lectureFixtures.js';

const DATE = '2026-12-04';
const clients: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

const zero = {
  call_sec_used: 0,
  call_sec_refunded: 0,
  call_starts: 0,
  lecture_success: 0,
  tts_sec_success: 0,
  tts_sec_failed: 0,
  coach_msgs: 0,
};

async function seedCounters(env: TestEnv, uid: string, kind: 'real' | 'test', fields: Partial<UsageDaily>): Promise<void> {
  const doc: UsageDaily = {
    uid,
    date: DATE,
    account_kind: kind,
    ...zero,
    coach_cost_usd: 0,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
    ...fields,
  };
  await setValidated(env.store, UsageDailySchema, usageDailyDocPath(uid, DATE), doc);
}

function envAt(hhmm = '09:00'): TestEnv {
  const env = createTestEnv({ now: kstAt(DATE, hhmm) });
  return env;
}

describe('S5-3 acceptance 2: real bucket boundaries (limit passes, limit + 1 is 429)', () => {
  it('call seconds: 600 s is the limit; a start needs 60 s left, so 540 s used starts and 541 s is CAP_CALL_SEC', () => {
    expect(DAILY_CAP_TABLE.call_sec.real).toBe(600);
    expect(callStartCap('real', { ...zero, call_sec_used: 540 })).toBeNull();
    expect(callStartCap('real', { ...zero, call_sec_used: 541 })).toBe('CAP_CALL_SEC');
    expect(callStartCap('real', { ...zero, call_sec_used: 600 })).toBe('CAP_CALL_SEC');
  });

  it('call starts: the 8th start passes (7 done), the 9th is CAP_CALL_STARTS (8 done)', () => {
    expect(callStartCap('real', { ...zero, call_starts: 7 })).toBeNull();
    expect(callStartCap('real', { ...zero, call_starts: 8 })).toBe('CAP_CALL_STARTS');
  });

  it('lectures: the 2nd successful lecture passes (1 done), the 3rd is CAP_LECTURE (2 done)', () => {
    expect(lectureGenerateCap('real', { ...zero, lecture_success: 1 })).toBeNull();
    expect(lectureGenerateCap('real', { ...zero, lecture_success: 2 })).toBe('CAP_LECTURE');
  });

  it('TTS success: one more lecture (370 s max) may reach exactly 1,200 s, 1,201 s is CAP_TTS', () => {
    expect(ttsSuccessWouldExceed('real', 830, 370)).toBe(false); // 1,200
    expect(ttsSuccessWouldExceed('real', 831, 370)).toBe(true); // 1,201
    expect(lectureGenerateCap('real', { ...zero, tts_sec_success: 830 })).toBeNull();
    expect(lectureGenerateCap('real', { ...zero, tts_sec_success: 831 })).toBe('CAP_TTS');
  });

  it('coach: the 40th message passes (39 sent), the 41st is CAP_COACH (40 sent)', () => {
    expect(coachMessageCap('real', { coach_msgs: 39 })).toBeNull();
    expect(coachMessageCap('real', { coach_msgs: 40 })).toBe('CAP_COACH');
  });

  it('POST /api/calls: 8 starts succeed, the 9th answers 429 CAP_CALL_STARTS, writes no call and counts one 429', async () => {
    const env = envAt();
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    const client = await env.authedRequest(account.uid);
    clients.push(client);
    // POST만 하고 통화를 잇지 않으므로 통화 초는 쓰지 않고 시작 횟수만 오른다.
    for (let i = 0; i < 8; i += 1) {
      expect((await client.post('/api/calls', {})).status).toBe(201);
    }
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ call_starts: 8, cap_429_count: 0 });
    const callsBefore = env.store.paths().filter((path) => path.includes('/calls/')).length;
    const ninth = await client.post('/api/calls', {});
    expect(ninth.status).toBe(429);
    expect(await ninth.json()).toEqual({ error: 'CAP_CALL_STARTS', message_ko: expect.any(String) });
    expect(env.store.paths().filter((path) => path.includes('/calls/')).length).toBe(callsBefore);
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ call_starts: 8, cap_429_count: 1 });
    expect(env.store.paths().filter((path) => path.startsWith('ops_alerts/'))).toEqual([]);
  });

  it('two starts at the same moment with 7 used: the transaction lets exactly one through', async () => {
    const env = envAt();
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedCounters(env, account.uid, 'real', { call_starts: 7 });
    const results = await Promise.allSettled([env.calls.createCall(env.store, account), env.calls.createCall(env.store, account)]);
    const ok = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(CallError);
    expect(rejected[0]?.reason).toMatchObject({ code: 'CAP_CALL_STARTS', httpStatus: 429 });
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ call_starts: 8, cap_429_count: 1 });
  });

  it('manual regeneration at the lecture and TTS boundaries (module), and 429 + one counted 429 over HTTP', async () => {
    const env = envAt();
    // 시도마다 ready 강의가 있는 새 real 계정(재생성이 잡을 generating으로 바꾸므로).
    const attempt = async (fields: Partial<UsageDaily>): Promise<string> => {
      const fresh = await seedCallReadyAccount(env, { kind: 'real' });
      await seedCounters(env, fresh.uid, 'real', fields);
      await seedJob(env, fresh.uid, DATE, ['m1'], { status: 'ready', stage: 'done' });
      return startRegeneration(env.lectureDeps(), fresh.uid, DATE, 'real').then(
        () => 'ok',
        (error: { code: string }) => error.code,
      );
    };
    expect(await attempt({ lecture_success: 1 })).toBe('ok');
    expect(await attempt({ lecture_success: 2 })).toBe('CAP_LECTURE');
    expect(await attempt({ lecture_success: 1, tts_sec_success: 830 })).toBe('ok');
    expect(await attempt({ lecture_success: 1, tts_sec_success: 831 })).toBe('CAP_TTS');
    expect(await attempt({ lecture_success: 1, tts_sec_failed: 599.9 })).toBe('ok');
    expect(await attempt({ lecture_success: 1, tts_sec_failed: 600 })).toBe('CAP_TTS');

    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedCounters(env, account.uid, 'real', { lecture_success: 2 });
    await seedJob(env, account.uid, DATE, ['m1'], { status: 'ready', stage: 'done' });
    const client = await env.authedRequest(account.uid);
    clients.push(client);
    const response = await client.post(`/api/lectures/${DATE}/regenerate`, { confirm: true });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: 'CAP_LECTURE' });
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ lecture_success: 2, cap_429_count: 1 });
  });

  it('coach messages: 39 → the 40th is admitted and counted, the 41st is 429 CAP_COACH and not counted as a message', async () => {
    const env = envAt();
    const sink = (line: string): void => {
      env.logs.push(line);
    };
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedCounters(env, account.uid, 'real', { coach_msgs: 39 });
    await admitCoachMessage({ db: env.store, clock: env.clock, sink }, account);
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ coach_msgs: 40, cap_429_count: 0 });
    const error = await admitCoachMessage({ db: env.store, clock: env.clock, sink }, account).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CapExceededError);
    expect(error).toMatchObject({ code: 'CAP_COACH', httpStatus: 429 });
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ coach_msgs: 40, cap_429_count: 1 });
  });

  it('coach messages at the same moment with 39 sent: exactly one is admitted', async () => {
    const env = envAt();
    const sink = (line: string): void => {
      env.logs.push(line);
    };
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedCounters(env, account.uid, 'real', { coach_msgs: 39 });
    const results = await Promise.allSettled([
      admitCoachMessage({ db: env.store, clock: env.clock, sink }, account),
      admitCoachMessage({ db: env.store, clock: env.clock, sink }, account),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await readUsageDoc(env, account.uid, DATE)).toMatchObject({ coach_msgs: 40, cap_429_count: 1 });
  });
});

describe('S5-3 acceptance 3: seconds lost to a server-side drop are not charged to the 10-minute cap', () => {
  const charged = (reason: EndReason, sec: number): number => {
    const delta = usageDelta(sec, resolveEndTransition({ from: 'live', reason, engineFatal: false, beforeFirstAudio: false }));
    return netCallSec({ call_sec_used: delta.used, call_sec_refunded: delta.refunded });
  };

  it('server_restart, engine_error and instruction_missing are refunded; user_hangup, network_drop, limit_reached and reconnect_exhausted are charged', () => {
    expect(charged('server_restart', 300)).toBe(0);
    expect(charged('engine_error', 300)).toBe(0);
    expect(charged('instruction_missing', 300)).toBe(0);
    expect(charged('user_hangup', 300)).toBe(300);
    expect(charged('network_drop', 300)).toBe(300);
    expect(charged('limit_reached', 300)).toBe(300);
    expect(charged('reconnect_exhausted', 300)).toBe(300);
  });

  it('a refund larger than the usage never pushes the net below 0 (remaining stays at the limit, not above)', () => {
    expect(netCallSec({ call_sec_used: 100, call_sec_refunded: 300 })).toBe(0);
    expect(remainingCallSecFor('real', { call_sec_used: 100, call_sec_refunded: 300 })).toBe(600);
    expect(remainingCallSec(600, { call_sec_used: 100, call_sec_refunded: 300 })).toBe(600);
  });

  it('end to end: a live call stuck after a server restart is closed by reviews/run with a full refund, so the user can call again', async () => {
    const env = envAt('09:00');
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    // 앞 통화로 540초를 썼다(남은 60초). 이어서 서버 재시작으로 300초짜리 통화가 끊겼다.
    await seedCounters(env, account.uid, 'real', { call_sec_used: 540, call_starts: 1 });
    const startedAt = new Date(env.clock.now().getTime() - 600_000);
    await seedCall(env, account.uid, {
      account_kind: 'real',
      status: 'live',
      started_at: Timestamp.fromDate(startedAt),
      last_heartbeat_at: Timestamp.fromDate(new Date(startedAt.getTime() + 300_000)),
    });
    await runReviewsJob(env);
    const usage = await readUsageDoc(env, account.uid, DATE);
    expect(usage).toMatchObject({ call_sec_used: 840, call_sec_refunded: 300 });
    expect(netCallSec(usage)).toBe(540);
    expect(callStartCap('real', usage)).toBeNull();
    await expect(env.calls.createCall(env.store, account)).resolves.toMatchObject({ call_id: expect.any(String) });
  });
});

describe('S5-3 acceptance 7: TTS failed synthesis (600 s) is in the cap table and counted apart from success (1,200 s)', () => {
  it('the table has both rows with their own values', () => {
    expect(DAILY_CAP_TABLE.tts_sec_success).toBe(DAILY_TTS_SUCCESS_SEC_LIMIT);
    expect(DAILY_CAP_TABLE.tts_sec_failed).toBe(DAILY_TTS_FAILED_SEC_LIMIT);
    expect(DAILY_CAP_TABLE.tts_sec_success.real).toBe(1200);
    expect(DAILY_CAP_TABLE.tts_sec_failed.real).toBe(600);
  });

  it('failed seconds reach the cap at 600 s regardless of success seconds, and success seconds ignore failed ones', () => {
    expect(ttsFailedCapReached('real', 599.9)).toBe(false);
    expect(ttsFailedCapReached('real', 600)).toBe(true);
    expect(lectureGenerateCap('real', { ...zero, tts_sec_failed: 599.9, tts_sec_success: 830 })).toBeNull();
    expect(lectureGenerateCap('real', { ...zero, tts_sec_failed: 600, tts_sec_success: 0 })).toBe('CAP_TTS');
  });

  it('LectureModule writes failed and success seconds into separate counters', async () => {
    const env = envAt();
    await seedCounters(env, 'u1', 'real', {});
    const now = env.clock.now();
    await env.store.runTransaction(async (tx) => {
      const existing = UsageDailySchema.parse(await tx.get(usageDailyDocPath('u1', DATE))) as UsageDaily;
      txIncrementLectureUsage(tx, existing, { uid: 'u1', date: DATE, accountKind: 'real', now, ttsSecFailed: 120.4 });
    });
    await env.store.runTransaction(async (tx) => {
      const existing = UsageDailySchema.parse(await tx.get(usageDailyDocPath('u1', DATE))) as UsageDaily;
      txIncrementLectureUsage(tx, existing, { uid: 'u1', date: DATE, accountKind: 'real', now, ttsSecSuccess: 365, lectureSuccess: 1 });
    });
    expect(await readUsageDoc(env, 'u1', DATE)).toMatchObject({ tts_sec_failed: 120.4, tts_sec_success: 365, lecture_success: 1 });
  });
});
