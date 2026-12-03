import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallDetailResponse } from '../../../shared/types/api.js';
import { seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { seedCallReadyAccount } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { clientFor, closeAll, endCall } from '../../helpers/endFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

async function reviewed() {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  const account = await seedCallReadyAccount(env);
  const call = await seedEndedCallWithAudio(env, account.uid);
  await endCall(env, account.uid, call.call_id);
  return { env, account, call };
}

describe('acceptance 9: GET /api/calls/:id (API-14)', () => {
  it('returns my call with transcript and recording state, and writes nothing', async () => {
    const { env, account, call } = await reviewed();
    const snapshot = JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]));
    const client = await clientFor(env, account.uid);
    const response = await client.get(`/api/calls/${call.call_id}`);
    expect(response.status).toBe(200);
    const json = (await response.json()) as CallDetailResponse;
    expect(json.session).toMatchObject({ call_id: call.call_id, status: 'reviewed', qualified: true, duration_sec: 200 });
    expect(json.transcript?.source).toBe('verbatim_stt');
    expect(json.transcript?.turns.length).toBeGreaterThan(0);
    expect(json.recording).toMatchObject({ upload_status: 'verified', playable: true, tracks: 'mixed' });
    expect(typeof json.recording?.expires_at).toBe('string');
    expect(JSON.stringify(json)).not.toMatch(/drive_file_id|audio_sha256|drive_path/);
    expect(JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]))).toBe(snapshot);
  });

  it('someone else\'s call and unknown ids are 404, never 403', async () => {
    const { env, call } = await reviewed();
    const other = await seedCallReadyAccount(env);
    const client = await clientFor(env, other.uid);
    expect((await client.get(`/api/calls/${call.call_id}`)).status).toBe(404);
    expect((await client.get('/api/calls/01HZZZZZZZZZZZZZZZZZZZZZZZ')).status).toBe(404);
    expect((await client.get('/api/calls/nope')).status).toBe(404);
  });

  it('after 14 days the recording is no longer playable but the transcript stays', async () => {
    const { env, account, call } = await reviewed();
    env.clock.advanceBy(15 * 24 * 60 * 60 * 1000);
    const client = await clientFor(env, account.uid);
    const json = (await (await client.get(`/api/calls/${call.call_id}`)).json()) as CallDetailResponse;
    expect(json.recording?.playable).toBe(false);
    expect(json.transcript?.turns.length).toBeGreaterThan(0);
  });

  it('requires a session (401)', async () => {
    const { env, account, call } = await reviewed();
    const none = await env.authedRequest(account.uid, { noSession: true });
    expect((await none.get(`/api/calls/${call.call_id}`)).status).toBe(401);
    await none.close();
  });
});
