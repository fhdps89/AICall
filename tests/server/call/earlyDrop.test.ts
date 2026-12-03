import { describe, expect, it } from 'vitest';
import { CALL_WS_CLOSE } from '../../../shared/types/ws.js';
import { createTestEnv } from '../../helpers/createTestEnv.js';
import { readCall, readUsageDoc, seedCallReadyAccount, startLiveCall } from '../../helpers/callFixtures.js';

const NOW = '2026-12-03T01:00:00.000Z';

describe('edge: the connection drops within 60s of going live', () => {
  it('abnormal close at 5s → ended_interrupted(network_drop), 5s charged, no refund; no heartbeat written yet', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    await call.frameAt(5);
    call.runtime.onClientClose(1006);
    await call.runtime.settled();
    const session = await readCall(env, account.uid, call.callId);
    expect(session).toMatchObject({ status: 'ended_interrupted', end_reason: 'network_drop', duration_sec: 5 });
    expect(session.last_heartbeat_at?.toMillis()).toBe(call.liveStartMs); // 60초 안이라 갱신 없음(live 진입 때 값)
    expect(await readUsageDoc(env, account.uid, '2026-12-03')).toMatchObject({ call_sec_used: 5, call_sec_refunded: 0, call_starts: 1 });
  });

  it('normal close at 3s → ended(user_hangup); a heartbeat is written only after 60s of frames', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    await call.frameAt(59);
    expect((await readCall(env, account.uid, call.callId)).last_heartbeat_at?.toMillis()).toBe(call.liveStartMs);
    await call.frameAt(60);
    expect((await readCall(env, account.uid, call.callId)).last_heartbeat_at?.toMillis()).toBe(call.liveStartMs + 60_000);
    call.runtime.onClientClose(CALL_WS_CLOSE.NORMAL);
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended', end_reason: 'user_hangup' });
  });
});
