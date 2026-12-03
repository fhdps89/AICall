import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readCall, readUsageDoc, seedCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';

const START = '2026-12-03T01:00:00.000Z'; // KST 10:00, 날짜 2026-12-03
const TODAY = '2026-12-03';
const at = (offsetSec: number): Date => new Date(new Date(START).getTime() + offsetSec * 1000);
const ts = (offsetSec: number): Timestamp => Timestamp.fromDate(at(offsetSec));

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

async function run(env: TestEnv, body: unknown = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.post('/internal/jobs/reviews/run', body, { headers: { 'X-Internal-Secret': env.internalSecret } });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe('acceptance 4: reviews/run stuck cleanup', () => {
  it('live with a heartbeat gap of exactly 2:00 stays; 2:00.001 → ended_interrupted(server_restart)', async () => {
    const env = createTestEnv({ now: START });
    const account = await seedCallReadyAccount(env);
    const call = await seedCall(env, account.uid, { status: 'live', started_at: ts(0), last_heartbeat_at: ts(60) });

    env.clock.set(at(60 + 120));
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('live');

    env.clock.set(at(60 + 120).getTime() + 1);
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 1 } });
    const closed = await readCall(env, account.uid, call.call_id);
    expect(closed).toMatchObject({ status: 'ended_interrupted', end_reason: 'server_restart', duration_sec: 60 });
    expect(closed.ended_at).not.toBeNull();
    // 보상 사유: 쓴 초만큼 보상분도 올라 남은 상한은 그대로다.
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 60, call_sec_refunded: 60 });
    // 이미 닫힌 통화는 다시 처리하지 않는다.
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });
  });

  it('created and connecting for exactly 60s stay; past 60s → failed with no usage charged', async () => {
    const env = createTestEnv({ now: START });
    const account = await seedCallReadyAccount(env);
    const created = await seedCall(env, account.uid, { status: 'created', started_at: ts(0) });
    const connecting = await seedCall(env, account.uid, { status: 'connecting', started_at: ts(0) });

    env.clock.set(at(60));
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 0 } });

    env.clock.set(at(60).getTime() + 1);
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 2 } });
    for (const id of [created.call_id, connecting.call_id]) {
      const closed = await readCall(env, account.uid, id);
      expect(closed.status).toBe('failed');
      expect(closed.ended_at).not.toBeNull();
    }
    expect(await readUsageDoc(env, account.uid, TODAY)).toBeNull();
  });

  it('a live call whose heartbeat was refreshed is not touched; an ended call is no longer ignored (S3-1 reviews it, no material → qualified=false)', async () => {
    const env = createTestEnv({ now: START });
    const account = await seedCallReadyAccount(env);
    const alive = await seedCall(env, account.uid, { status: 'live', started_at: ts(0), last_heartbeat_at: ts(300) });
    const done = await seedCall(env, account.uid, { status: 'ended', end_reason: 'user_hangup', started_at: ts(0), ended_at: ts(10), duration_sec: 10 });
    env.clock.set(at(300 + 119));
    expect(await run(env)).toEqual({ status: 200, json: { remaining: 0, processed: 1 } });
    expect((await readCall(env, account.uid, alive.call_id)).status).toBe('live');
    expect(await readCall(env, account.uid, done.call_id)).toMatchObject({ status: 'reviewed', qualified: false });
  });

  it('a call that dropped right after start is closed with started_at→last heartbeat as its duration (live entry heartbeat), refunded so net use is 0', async () => {
    const env = createTestEnv({ now: START });
    const account = await seedCallReadyAccount(env);
    const call = await seedCall(env, account.uid, { status: 'live', started_at: ts(0), last_heartbeat_at: ts(8) });
    env.clock.set(at(8 + 121));
    expect((await run(env)).json).toEqual({ remaining: 0, processed: 1 });
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'ended_interrupted', end_reason: 'server_restart', duration_sec: 8 });
    const usage = await readUsageDoc(env, account.uid, TODAY);
    expect((usage?.call_sec_used ?? 0) - (usage?.call_sec_refunded ?? 0)).toBe(0);
  });

  it('needs the internal secret and a {} body', async () => {
    const env = createTestEnv({ now: START });
    const client = await env.anonymousRequest();
    open.push(client);
    expect((await client.post('/internal/jobs/reviews/run', {})).status).toBe(404);
    expect((await run(env, { x: 1 })).status).toBe(400);
  });
});
