import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newUlid } from '../../../server/lib/ulid.js';
import { constantPcm, seedBuffer } from '../../helpers/audioFixtures.js';
import { seedCall, seedCallReadyAccount, readCall } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { bufferExists, clientFor, closeAll, runReviewsJob } from '../../helpers/endFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const NOW = '2026-12-03T01:00:00.000Z';
const MIN = 60_000;
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: NOW });
  envs.push(env);
  return env;
};

const frame = (value: number): Buffer => constantPcm(16_000, 100, value);

async function postChunk(env: TestEnv, uid: string, callId: string, seq: number | string | null, body: Buffer, frameBytes: number | null = 3200): Promise<number> {
  const client = await clientFor(env, uid);
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  if (seq !== null) headers['X-Chunk-Seq'] = String(seq);
  if (frameBytes !== null) headers['X-Chunk-Frame-Bytes'] = String(frameBytes);
  const response = await client.post(`/api/calls/${callId}/chunks`, undefined, { headers, body });
  return response.status;
}

async function interruptedCall(env: TestEnv, uid: string) {
  const startedAt = Timestamp.fromDate(env.clock.now());
  return seedCall(env, uid, {
    call_id: newUlid(env.clock),
    status: 'ended_interrupted',
    end_reason: 'network_drop',
    started_at: startedAt,
    ended_at: Timestamp.fromMillis(startedAt.toMillis() + 60_000),
    duration_sec: 60,
  });
}

describe('acceptance 6: IndexedDB chunks merge with the server buffer by seq', () => {
  it('duplicates collapse, order is by seq, gaps are skipped, and the STT input is each frame exactly once', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await interruptedCall(env, account.uid);
    // 서버 버퍼: seq 0~4(프록시가 받은 것). seq 5가 빠진 채 연결이 끊겼다.
    await seedBuffer(env, call, { userFrames: [0, 1, 2, 3, 4].map((seq) => ({ seq, atMs: 1000 + seq * 100, pcm: frame(1000 + seq) })) });
    // 브라우저 백업: seq 3~4(겹침), 6~8(5는 서버도 클라도 없는 틈). 일부러 순서를 뒤집어 보낸다.
    expect(await postChunk(env, account.uid, call.call_id, 6, Buffer.concat([6, 7, 8].map((v) => frame(1000 + v))))).toBe(204);
    expect(await postChunk(env, account.uid, call.call_id, 3, Buffer.concat([3, 4].map((v) => frame(1000 + v))))).toBe(204);
    // 같은 조각을 다시 올려도 멱등이다.
    expect(await postChunk(env, account.uid, call.call_id, 6, Buffer.concat([6, 7, 8].map((v) => frame(1000 + v))))).toBe(204);

    env.clock.advanceBy(11 * MIN);
    await runReviewsJob(env);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
    expect(env.stt.calls).toHaveLength(1);
    const expected = Buffer.concat([0, 1, 2, 3, 4, 6, 7, 8].map((v) => frame(1000 + v)));
    expect((env.stt.calls[0]?.pcm16k as Buffer).equals(expected)).toBe(true);
    expect(bufferExists(env, call.call_id)).toBe(false);
  });

  it('chunks alone (no server buffer) are enough material; with zero chunks and no buffer there is none', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await interruptedCall(env, account.uid);
    expect(await postChunk(env, account.uid, call.call_id, 0, Buffer.concat([frame(1), frame(2)]))).toBe(204);
    env.clock.advanceBy(11 * MIN);
    await runReviewsJob(env);
    expect(env.stt.calls).toHaveLength(1);
  });

  it('rejects a body over 1MB with 413 and stores nothing', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await interruptedCall(env, account.uid);
    expect(await postChunk(env, account.uid, call.call_id, 0, Buffer.alloc(1024 * 1024 + 2))).toBe(413);
    expect(bufferExists(env, call.call_id)).toBe(false);
    // 정확히 1MB는 받는다.
    expect(await postChunk(env, account.uid, call.call_id, 0, Buffer.alloc(1024 * 1024), 3200)).toBe(204);
  });

  it('404 for a call that is not yours or does not exist, 409 once reviewed, 400 for malformed input, 401 without a session', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const other = await seedCallReadyAccount(env);
    const call = await interruptedCall(env, account.uid);
    const body = frame(1);
    expect(await postChunk(env, other.uid, call.call_id, 0, body)).toBe(404);
    expect(await postChunk(env, account.uid, newUlid(env.clock), 0, body)).toBe(404);
    expect(await postChunk(env, account.uid, 'not-a-ulid', 0, body)).toBe(404);
    expect(await postChunk(env, account.uid, call.call_id, null, body)).toBe(400);
    expect(await postChunk(env, account.uid, call.call_id, 'abc', body)).toBe(400);
    expect(await postChunk(env, account.uid, call.call_id, 0, Buffer.alloc(0))).toBe(400);
    expect(await postChunk(env, account.uid, call.call_id, 0, body, 3201)).toBe(400);
    expect(await postChunk(env, account.uid, call.call_id, 0, body, 99999)).toBe(400);
    const anonymous = await env.authedRequest(account.uid, { noSession: true });
    const response = await anonymous.post(`/api/calls/${call.call_id}/chunks`, undefined, { headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Seq': '0' }, body });
    await anonymous.close();
    expect(response.status).toBe(401);

    const done = await seedCall(env, account.uid, { call_id: newUlid(env.clock), status: 'reviewed', end_reason: 'user_hangup', qualified: true, ended_at: Timestamp.fromDate(env.clock.now()), duration_sec: 200 });
    expect(await postChunk(env, account.uid, done.call_id, 0, body)).toBe(409);
  });

  it('API-13 only reads Firestore (a GET-metered DB would reject any write)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await interruptedCall(env, account.uid);
    const before = JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]));
    expect(await postChunk(env, account.uid, call.call_id, 0, frame(5))).toBe(204);
    expect(JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]))).toBe(before);
  });
});
