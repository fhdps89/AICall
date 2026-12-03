import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { clientFor, closeAll, endCall, FlakyDrive } from '../../helpers/endFixtures.js';
import { probeMp3 } from '../../helpers/audioFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

async function setup(drive?: FlakyDrive) {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z', ...(drive ? { drive } : {}) });
  envs.push(env);
  const account = await seedCallReadyAccount(env);
  const call = await seedEndedCallWithAudio(env, account.uid);
  await endCall(env, account.uid, call.call_id);
  return { env, account, call };
}

describe('acceptance 10: GET /api/calls/:id/recording (API-15)', () => {
  it('streams the whole mp3 with 200 and the private headers when there is no Range', async () => {
    const { env, account, call } = await setup();
    const client = await clientFor(env, account.uid);
    const response = await client.get(`/api/calls/${call.call_id}/recording`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    const body = Buffer.from(await response.arrayBuffer());
    expect(Number(response.headers.get('content-length'))).toBe(body.length);
    expect(probeMp3(body)).toMatchObject({ sampleRate: 44100, channels: 1, bitRate: 192_000 });
  });

  it('answers a Range with 206, Content-Range and exactly those bytes', async () => {
    const { env, account, call } = await setup();
    const client = await clientFor(env, account.uid);
    const full = Buffer.from(await (await client.get(`/api/calls/${call.call_id}/recording`)).arrayBuffer());
    const response = await client.get(`/api/calls/${call.call_id}/recording`, { headers: { Range: 'bytes=100-299' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 100-299/${full.length}`);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await response.arrayBuffer()).equals(full.subarray(100, 300))).toBe(true);
    const tail = await client.get(`/api/calls/${call.call_id}/recording`, { headers: { Range: 'bytes=-50' } });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer()).equals(full.subarray(full.length - 50))).toBe(true);
    const bad = await client.get(`/api/calls/${call.call_id}/recording`, { headers: { Range: `bytes=${full.length + 10}-` } });
    expect(bad.status).toBe(416);
  });

  it('writes nothing to Firestore', async () => {
    const { env, account, call } = await setup();
    const snapshot = JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]));
    const client = await clientFor(env, account.uid);
    await (await client.get(`/api/calls/${call.call_id}/recording`)).arrayBuffer();
    await (await client.get(`/api/calls/${call.call_id}/recording`, { headers: { Range: 'bytes=0-9' } })).arrayBuffer();
    expect(JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]))).toBe(snapshot);
  });

  it('401 without a session, 404 for another account', async () => {
    const { env, account, call } = await setup();
    const none = await env.authedRequest(account.uid, { noSession: true });
    expect((await none.get(`/api/calls/${call.call_id}/recording`)).status).toBe(401);
    await none.close();
    const other = await seedCallReadyAccount(env);
    expect((await (await clientFor(env, other.uid)).get(`/api/calls/${call.call_id}/recording`)).status).toBe(404);
  });

  it('404 once expired (14 days) and while the upload is still pending', async () => {
    const { env, account, call } = await setup();
    env.clock.advanceBy(14 * 24 * 60 * 60 * 1000 + 60_000);
    expect((await (await clientFor(env, account.uid)).get(`/api/calls/${call.call_id}/recording`)).status).toBe(404);

    const drive = new FlakyDrive();
    const pending = await setup(drive);
    expect((await (await clientFor(pending.env, pending.account.uid)).get(`/api/calls/${pending.call.call_id}/recording`)).status).toBe(404);
  });
});
