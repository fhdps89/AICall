import { describe, expect, it } from 'vitest';
import { kstDate } from '../../../server/lib/kstDate.js';
import {
  CallLimitTracker,
  canStartCall,
  dailyCallLimitSec,
  remainingCallSec,
} from '../../../server/modules/call/dailyLimit.js';
import { CallError } from '../../../server/modules/call/errors.js';
import { CallStartError } from '../../../server/modules/call/errors.js';
import { CALL_WS_CLOSE } from '../../../shared/types/ws.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import {
  injectedTexts,
  readCall,
  readUsageDoc,
  RecordingChannel,
  seedCallReadyAccount,
  seedUsage,
  startLiveCall,
} from '../../helpers/callFixtures.js';

const NOW = '2026-12-03T01:00:00.000Z'; // KST 10:00
const TODAY = '2026-12-03';

describe('daily call limit rules', () => {
  it('limits are real 600s and test 1800s', () => {
    expect(dailyCallLimitSec('real')).toBe(600);
    expect(dailyCallLimitSec('test')).toBe(1800);
  });

  it('remaining = limit - (used - refunded), never negative', () => {
    expect(remainingCallSec(600, null)).toBe(600);
    expect(remainingCallSec(600, { call_sec_used: 500, call_sec_refunded: 0 })).toBe(100);
    // 보상분이 있으면 남은 상한이 늘어난다.
    expect(remainingCallSec(600, { call_sec_used: 600, call_sec_refunded: 120 })).toBe(120);
    expect(remainingCallSec(600, { call_sec_used: 700, call_sec_refunded: 0 })).toBe(0);
  });

  it('start boundary: 59s rejected, 60s and 61s allowed', () => {
    expect(canStartCall(59)).toBe(false);
    expect(canStartCall(60)).toBe(true);
    expect(canStartCall(61)).toBe(true);
  });

  it('wrap-up exactly once at 60s remaining (not at 61s), limit_reached at 0s', () => {
    const tracker = new CallLimitTracker(600);
    expect(tracker.evaluate(0)).toBe('none');
    expect(tracker.evaluate(539)).toBe('none'); // 남은 61초
    expect(tracker.evaluate(540)).toBe('wrap_up'); // 남은 60초
    expect(tracker.evaluate(541)).toBe('none'); // 남은 59초, 이미 보냄
    expect(tracker.evaluate(599.9)).toBe('none');
    expect(tracker.evaluate(600)).toBe('limit_reached');
  });

  it('wrap-up still fires once if the first frame is already past the 60s mark (59s remaining)', () => {
    const tracker = new CallLimitTracker(600);
    expect(tracker.evaluate(541)).toBe('wrap_up');
    expect(tracker.evaluate(542)).toBe('none');
  });
});

async function startRejected(env: TestEnv, remaining: number): Promise<unknown> {
  const account = await seedCallReadyAccount(env, { kind: 'real' });
  await seedUsage(env, account.uid, TODAY, { used: 600 - remaining, kind: 'real' });
  try {
    await env.calls.createCall(env.store, account);
    return null;
  } catch (error) {
    return error;
  }
}

describe('POST /api/calls start check', () => {
  it('rejects the start with 429 CAP_CALL_SEC at 59s remaining and allows 60s and 61s', async () => {
    const rejected = await startRejected(createTestEnv({ now: NOW }), 59);
    expect(rejected).toBeInstanceOf(CallError);
    expect(rejected).toMatchObject({ code: 'CAP_CALL_SEC', httpStatus: 429 });
    expect(await startRejected(createTestEnv({ now: NOW }), 60)).toBeNull();
    expect(await startRejected(createTestEnv({ now: NOW }), 61)).toBeNull();
  });

  it('over HTTP: 429 body and no call document or call_starts written', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedUsage(env, account.uid, TODAY, { used: 541, kind: 'real' });
    const client = await env.authedRequest(account.uid);
    const response = await client.post('/api/calls', {});
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: 'CAP_CALL_SEC' });
    expect((await readUsageDoc(env, account.uid, TODAY))?.call_starts).toBe(0);
    expect(env.store.paths().filter((path) => path.includes('/calls/'))).toEqual([]);
    await client.close();
  });

  it('refunded seconds raise the remaining limit so a call can start again', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedUsage(env, account.uid, TODAY, { used: 600, refunded: 0, kind: 'real' });
    await expect(env.calls.createCall(env.store, account)).rejects.toMatchObject({ code: 'CAP_CALL_SEC' });
    await seedUsage(env, account.uid, TODAY, { used: 600, refunded: 90, kind: 'real' });
    const call = await startLiveCall(env, account);
    expect(call.channel.events).toContainEqual({ type: 'remaining_sec', value: 90 });
  });

  it('re-checks the limit at init: if another call used it up meanwhile, init is refused and the call fails', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    const { call_id: callId } = await env.calls.createCall(env.store, account);
    await seedUsage(env, account.uid, TODAY, { used: 541, starts: 1, kind: 'real' });
    const error = await env.calls.startCall(account.uid, callId, new RecordingChannel()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CallStartError);
    expect((error as CallStartError).closeCode).toBe(CALL_WS_CLOSE.LIMIT);
    expect((await readCall(env, account.uid, callId)).status).toBe('failed');
    expect(env.liveEngines).toHaveLength(0); // 엔진에는 연결하지 않았다
  });
});

describe('limit handling during a call', () => {
  it('injects the wrap-up nudge at 60s remaining and ends with limit_reached (ended) at 0s', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedUsage(env, account.uid, TODAY, { used: 400, kind: 'real' }); // 남은 200초
    const call = await startLiveCall(env, account);
    const base = injectedTexts(call).length;

    await call.frameAt(139); // 남은 61초
    expect(call.runtime.injected.filter((turn) => turn.kind === 'wrap_up')).toHaveLength(0);
    await call.frameAt(140); // 남은 60초
    expect(call.runtime.injected.filter((turn) => turn.kind === 'wrap_up')).toHaveLength(1);
    expect(injectedTexts(call).slice(base).at(-1)).toContain('wrapping up');
    await call.frameAt(141); // 남은 59초
    expect(call.runtime.injected.filter((turn) => turn.kind === 'wrap_up')).toHaveLength(1);

    await call.frameAt(199.4);
    expect(call.runtime.status).toBe('live');
    await call.frameAt(200);
    expect(call.runtime.status).toBe('ended');
    expect(call.channel.events.at(-1)).toEqual({ type: 'ended', end_reason: 'limit_reached' });
    expect(call.channel.closed?.code).toBe(CALL_WS_CLOSE.NORMAL);

    const session = await readCall(env, account.uid, call.callId);
    expect(session).toMatchObject({ status: 'ended', end_reason: 'limit_reached', duration_sec: 200 });
    const usage = await readUsageDoc(env, account.uid, TODAY);
    expect(usage).toMatchObject({ call_sec_used: 600, call_sec_refunded: 0, call_starts: 1 });
    expect(remainingCallSec(600, usage)).toBe(0);
  });

  it('a call that starts with exactly 60s remaining gets the wrap-up right away', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    await seedUsage(env, account.uid, TODAY, { used: 540, kind: 'real' });
    const call = await startLiveCall(env, account);
    expect(call.runtime.injected.map((turn) => turn.kind)).toEqual(['wrap_up']);
  });

  it('a call started just before midnight is charged to the started_at date', async () => {
    const env = createTestEnv({ now: '2026-12-03T14:59:30.000Z' }); // KST 23:59:30
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    const call = await startLiveCall(env, account);
    expect(kstDate(env.clock.now())).toBe('2026-12-03');

    await call.frameAt(90); // KST 다음 날 00:01:00
    expect(kstDate(env.clock.now())).toBe('2026-12-04');
    call.runtime.onClientClose(CALL_WS_CLOSE.NORMAL);
    await call.runtime.settled();

    expect(await readUsageDoc(env, account.uid, '2026-12-03')).toMatchObject({ call_sec_used: 90, call_starts: 1 });
    expect(await readUsageDoc(env, account.uid, '2026-12-04')).toBeNull();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended', end_reason: 'user_hangup', duration_sec: 90 });
  });

  it('sends remaining_sec at ready and then every 30 seconds', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env); // test 1800초
    const call = await startLiveCall(env, account);
    await call.frameAt(29);
    await call.frameAt(30);
    await call.frameAt(45);
    await call.frameAt(61);
    expect(call.channel.events.filter((event) => event.type === 'remaining_sec')).toEqual([
      { type: 'remaining_sec', value: 1800 },
      { type: 'remaining_sec', value: 1770 },
      { type: 'remaining_sec', value: 1739 },
    ]);
  });
});
