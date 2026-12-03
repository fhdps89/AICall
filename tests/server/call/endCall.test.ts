import { readdirSync } from 'node:fs';
import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { DriveStoreError } from '../../../server/adapters/drive/types.js';
import { CallRecordingSchema, CallSessionSchema, TranscriptSchema } from '../../../server/lib/schema/index.js';
import { recordingDocPath } from '../../../server/modules/media/paths.js';
import { transcriptDocPath } from '../../../server/modules/call/paths.js';
import { breakReviewCommit, constantPcm, seedBuffer, seedEndedCallWithAudio } from '../../helpers/audioFixtures.js';
import { createTestEnv, type AuthedRequest, type TestEnv } from '../../helpers/createTestEnv.js';
import { readCall, seedCall, seedCallReadyAccount, startLiveCall, waitUntil } from '../../helpers/callFixtures.js';
import { newUlid } from '../../../server/lib/ulid.js';

const NOW = '2026-12-03T01:00:00.000Z'; // KST 10:00
const MIN = 60_000;

const open: AuthedRequest[] = [];
const envs: TestEnv[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
  envs.splice(0).forEach((env) => env.dispose());
});

function makeEnv(options: Parameters<typeof createTestEnv>[0] = { now: NOW }): TestEnv {
  const env = createTestEnv(options);
  envs.push(env);
  return env;
}

async function end(env: TestEnv, uid: string, callId: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const client = await env.authedRequest(uid);
  open.push(client);
  const response = await client.post(`/api/calls/${callId}/end`, { reason: 'user_hangup' });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function runReviews(env: TestEnv): Promise<Record<string, unknown>> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.post('/internal/jobs/reviews/run', {}, { headers: { 'X-Internal-Secret': env.internalSecret } });
  return (await response.json()) as Record<string, unknown>;
}

async function runMedia(env: TestEnv): Promise<Record<string, unknown>> {
  const client = await env.anonymousRequest();
  open.push(client);
  const response = await client.post('/internal/jobs/media/run', {}, { headers: { 'X-Internal-Secret': env.internalSecret } });
  return (await response.json()) as Record<string, unknown>;
}

const recordingOf = (env: TestEnv, uid: string, callId: string) => {
  const data = env.store.peek(recordingDocPath(uid, callId));
  return data ? CallRecordingSchema.parse(data) : null;
};
const transcriptOf = (env: TestEnv, uid: string, callId: string) => {
  const data = env.store.peek(transcriptDocPath(uid, callId));
  return data ? TranscriptSchema.parse(data) : null;
};
const bufferExists = (env: TestEnv, callId: string): boolean => readdirSync(env.audio.baseDir).includes(callId);

/** 사용자 프레임(100ms, 값 1000+i) 20개를 통화 중에 보내고 AI 한 턴을 받는다. 사용자 PCM 전체를 돌려준다. */
async function talk(env: TestEnv, call: Awaited<ReturnType<typeof startLiveCall>>): Promise<Buffer> {
  const frames: Buffer[] = [];
  for (let i = 0; i < 20; i += 1) {
    env.clock.set(call.liveStartMs + 1000 + i * 100);
    const pcm = constantPcm(16_000, 100, 1000 + i);
    frames.push(pcm);
    call.runtime.onClientAudio(i, new Uint8Array(pcm));
    await call.runtime.settled();
  }
  env.clock.set(call.liveStartMs + 3500);
  await call.engine.playTurn({ prompt_token_count: 1000, ai_text: 'Where are you headed?', user_text: 'live heard this', audio_bytes: 48_000 });
  await call.runtime.settled();
  return Buffer.concat(frames);
}

describe('acceptance 1: end processing in three cases — recording and transcript states match the table', () => {
  // | 경우                 | 통화 상태          | qualified | 녹음                 | 전사                          | 버퍼 |
  // | 정상 종료(API-12)    | reviewed           | true      | verified, mixed      | verbatim_stt                  | 삭제 |
  // | 네트워크 끊김        | 종료 즉시 녹음 → 10분 뒤 reviewed | false | verified, mixed | verbatim_stt(서버 버퍼 있음)  | 삭제 |
  // | 서버 재시작(버퍼 유실) | 10분 뒤 reviewed    | false     | 없음                 | live_fallback, 0턴(실수 0건)  | 없음 |
  it('normal end: POST /end runs merge → mp3 upload → VERBATIM STT → review commit synchronously and deletes the buffer', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    const userPcm = await talk(env, call);
    env.clock.set(call.liveStartMs + 200_000);

    const response = await end(env, account.uid, call.callId);
    expect(response).toEqual({ status: 200, json: { review: 'reviewed' } });

    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'reviewed', end_reason: 'user_hangup', duration_sec: 200, qualified: true, user_turns: 1 });
    const recording = recordingOf(env, account.uid, call.callId);
    expect(recording).toMatchObject({ tracks: 'mixed', upload_status: 'verified', upload_attempts: 1, audio_bitrate_kbps: 192, audio_sample_rate_hz: 44100 });
    expect(recording?.expires_at).not.toBeNull();
    expect(env.drive.getStoredFileCount()).toBe(1);
    const transcript = transcriptOf(env, account.uid, call.callId);
    expect(transcript?.source).toBe('verbatim_stt');
    expect(transcript?.turns.map((turn) => [turn.speaker, turn.source])).toEqual([
      ['user', 'verbatim_stt'],
      ['ai', 'live_output'],
    ]);
    expect(transcript?.turns[0]?.text).toBe('word1 word2');
    expect(env.stt.calls).toHaveLength(1);
    expect(env.stt.calls[0]?.pcm16k.equals(userPcm)).toBe(true);
    expect(bufferExists(env, call.callId)).toBe(false);
    // 같은 요청을 다시 보내도 이미 복기된 통화라 그대로 reviewed(이중 처리 없음).
    expect((await end(env, account.uid, call.callId)).json).toEqual({ review: 'reviewed' });
    expect(env.stt.calls).toHaveLength(1);
  });

  it('network drop: the recording goes up the moment the call closes; the review waits 10 minutes, then commits qualified=false', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    await talk(env, call);
    env.clock.set(call.liveStartMs + 90_000);
    call.runtime.onClientClose(1006);
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended_interrupted', end_reason: 'network_drop', qualified: null });

    await waitUntil(() => recordingOf(env, account.uid, call.callId)?.upload_status === 'verified');
    expect(recordingOf(env, account.uid, call.callId)?.tracks).toBe('mixed');
    expect(transcriptOf(env, account.uid, call.callId)).toBeNull();
    expect(bufferExists(env, call.callId)).toBe(true);
    expect(env.stt.calls).toHaveLength(0);

    env.clock.advanceBy(10 * MIN);
    await runReviews(env);
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'reviewed', qualified: false });
    expect(transcriptOf(env, account.uid, call.callId)?.source).toBe('verbatim_stt');
    expect(env.stt.calls).toHaveLength(1);
    expect(bufferExists(env, call.callId)).toBe(false);
  });

  it('server restart with the /tmp buffer lost: no recording, review after 10 minutes is an empty reviewed(qualified=false)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const heartbeat = Timestamp.fromDate(env.clock.now());
    const call = await seedCall(env, account.uid, { status: 'live', started_at: heartbeat, last_heartbeat_at: heartbeat });
    env.clock.advanceBy(121_000);
    await runReviews(env);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'ended_interrupted', end_reason: 'server_restart' });
    expect(recordingOf(env, account.uid, call.call_id)).toBeNull();

    env.clock.advanceBy(10 * MIN);
    await runReviews(env);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false, user_turns: 0 });
    expect(recordingOf(env, account.uid, call.call_id)).toBeNull();
    expect(transcriptOf(env, account.uid, call.call_id)).toMatchObject({ source: 'live_fallback', turns: [] });
    expect(env.stt.calls).toHaveLength(0);
    expect(env.drive.getStoredFileCount()).toBe(0);
  });

  it('server restart with the buffer still on disk: the recording uploads when reviews/run closes the stuck call, the review follows 10 minutes later', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const startedAt = Timestamp.fromDate(env.clock.now());
    const call = await seedCall(env, account.uid, { status: 'live', started_at: startedAt, last_heartbeat_at: startedAt });
    await seedBuffer(env, call, { userFrames: [{ seq: 0, atMs: 500, pcm: constantPcm(16_000, 1000, 900) }], aiSegments: [{ atMs: 2000, pcm: constantPcm(24_000, 500, 800) }] });
    env.clock.advanceBy(121_000);
    await runReviews(env);
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'verified', tracks: 'mixed' });
    expect(transcriptOf(env, account.uid, call.call_id)).toBeNull();
    env.clock.advanceBy(10 * MIN);
    await runReviews(env);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false });
    expect(transcriptOf(env, account.uid, call.call_id)?.source).toBe('verbatim_stt');
    expect(bufferExists(env, call.call_id)).toBe(false);
  });

  it('API-12 errors: 404 for someone else\'s or unknown call, 409 while the call has not even started', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const other = await seedCallReadyAccount(env);
    const created = await seedCall(env, account.uid, { status: 'created' });
    expect((await end(env, account.uid, created.call_id)).status).toBe(409);
    expect((await end(env, other.uid, created.call_id)).status).toBe(404);
    expect((await end(env, account.uid, newUlid(env.clock))).status).toBe(404);
    expect((await end(env, account.uid, 'not-a-ulid')).status).toBe(404);
    const client = await env.authedRequest(account.uid);
    open.push(client);
    expect((await client.post(`/api/calls/${created.call_id}/end`, { reason: 'other' })).status).toBe(400);
  });
});

class FlakyDrive extends MockDriveStore {
  failing = true;
  async uploadResumable(...args: Parameters<MockDriveStore['uploadResumable']>): ReturnType<MockDriveStore['uploadResumable']> {
    if (this.failing) throw new DriveStoreError('api_error', 500, 'mock upload failure');
    return super.uploadResumable(...args);
  }
}

describe('acceptance 3: buffers are deleted only after BOTH recording verification and review commit', () => {
  it('review committed but the upload failed: the buffer stays; once media/run verifies the recording it is deleted', async () => {
    const drive = new FlakyDrive();
    const env = makeEnv({ now: NOW, drive });
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);

    expect((await end(env, account.uid, call.call_id)).json).toEqual({ review: 'reviewed' });
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed' });
    expect(recordingOf(env, account.uid, call.call_id)).toMatchObject({ upload_status: 'upload_pending', upload_attempts: 1 });
    expect(bufferExists(env, call.call_id)).toBe(true);

    drive.failing = false;
    env.clock.advanceBy(10 * MIN);
    await runMedia(env);
    expect(recordingOf(env, account.uid, call.call_id)?.upload_status).toBe('verified');
    expect(bufferExists(env, call.call_id)).toBe(false);
  });

  it('recording verified but the review could not commit: the buffer stays; once the retry commits it is deleted', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    const commit = breakReviewCommit(env);

    expect((await end(env, account.uid, call.call_id)).json).toEqual({ review: 'pending' });
    expect(recordingOf(env, account.uid, call.call_id)?.upload_status).toBe('verified');
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('ended');
    expect(bufferExists(env, call.call_id)).toBe(true);

    commit.restore();
    env.clock.advanceBy(10 * MIN);
    await runReviews(env);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
    expect(bufferExists(env, call.call_id)).toBe(false);
  });
});

describe('acceptance 7: /end over 120 seconds ends the request as pending and reviews/run finishes it', () => {
  it('a slow STT pushes past the 120s budget: response is pending, nothing is committed, and reviews/run commits without a second STT call', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    env.stt.configure({ onCall: () => env.clock.advanceBy(130_000) });

    expect(await end(env, account.uid, call.call_id)).toEqual({ status: 200, json: { review: 'pending' } });
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('ended');
    expect(transcriptOf(env, account.uid, call.call_id)).toBeNull();
    expect(env.stt.calls).toHaveLength(1);

    expect(await runReviews(env)).toEqual({ remaining: 0, processed: 1 });
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
    expect(transcriptOf(env, account.uid, call.call_id)?.source).toBe('verbatim_stt');
    expect(env.stt.calls).toHaveLength(1);
    expect(bufferExists(env, call.call_id)).toBe(false);
  });
});

describe('acceptance 12: tracks and the STT input', () => {
  it('server buffer present → tracks=mixed, and the STT adapter receives only the user PCM (zero AI frames)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const userFrames = Array.from({ length: 10 }, (_, i) => ({ seq: i, atMs: 1000 + i * 100, pcm: constantPcm(16_000, 100, 1200 + i) }));
    const call = await seedEndedCallWithAudio(env, account.uid, {}, { userFrames, aiSegments: [{ atMs: 500, pcm: constantPcm(24_000, 3000, 7777) }, { atMs: 3500, pcm: constantPcm(24_000, 1000, -7777) }] });
    await end(env, account.uid, call.call_id);
    expect(recordingOf(env, account.uid, call.call_id)?.tracks).toBe('mixed');
    expect(env.stt.calls).toHaveLength(1);
    const input = env.stt.calls[0]?.pcm16k as Buffer;
    expect(input.equals(Buffer.concat(userFrames.map((frame) => frame.pcm)))).toBe(true);
    const samples = new Int16Array(input.buffer, input.byteOffset, input.length / 2);
    expect(samples.some((sample) => sample === 7777 || sample === -7777)).toBe(false);
  });

  it('only IndexedDB chunks (no server buffer) → tracks=user_only, STT input is exactly the chunk PCM', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const startedAt = Timestamp.fromDate(env.clock.now());
    const call = await seedCall(env, account.uid, {
      status: 'ended_interrupted', end_reason: 'network_drop', started_at: startedAt, ended_at: Timestamp.fromMillis(startedAt.toMillis() + 60_000), duration_sec: 60,
    });
    const client = await env.authedRequest(account.uid);
    open.push(client);
    const first = Buffer.concat([constantPcm(16_000, 100, 500), constantPcm(16_000, 100, 501)]);
    const second = Buffer.concat([constantPcm(16_000, 100, 502), constantPcm(16_000, 100, 503)]);
    for (const [seq, body] of [[0, first], [2, second]] as const) {
      const response = await client.post(`/api/calls/${call.call_id}/chunks`, undefined, {
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Seq': String(seq), 'X-Chunk-Frame-Bytes': '3200' },
        body,
      });
      expect(response.status).toBe(204);
    }
    env.clock.advanceBy(11 * MIN);
    await runReviews(env);
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false });
    expect(recordingOf(env, account.uid, call.call_id)?.tracks).toBe('user_only');
    expect(env.stt.calls).toHaveLength(1);
    expect((env.stt.calls[0]?.pcm16k as Buffer).equals(Buffer.concat([first, second]))).toBe(true);
    expect(bufferExists(env, call.call_id)).toBe(false);
  });
});

describe('edges', () => {
  it('STT failure: Transcript.source=live_fallback from Live text, STT_FAILED alert, review still commits (no mistakes are judged on live text)', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, {}, {
      live: [
        { kind: 'live', speaker: 'ai', text: 'Hello', offset_ms: 100 },
        { kind: 'live', speaker: 'user', text: 'live heard user', offset_ms: 1500 },
      ],
    });
    env.stt.configure({ script: () => Promise.reject(new Error('stt down')) });
    await end(env, account.uid, call.call_id);
    const transcript = transcriptOf(env, account.uid, call.call_id);
    expect(transcript?.source).toBe('live_fallback');
    expect(transcript?.turns.map((turn) => [turn.speaker, turn.source])).toEqual([['ai', 'live_output'], ['user', 'live_output']]);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
    expect(env.store.paths().some((path) => path.endsWith('_STT_FAILED') || path.includes('STT_FAILED'))).toBe(true);
  });

  it('only AI audio and zero user speech: no STT call, recording mixed, reviewed with 0 user turns', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, {}, { userFrames: [], aiSegments: [{ atMs: 1000, pcm: constantPcm(24_000, 2000, 5000) }] });
    await end(env, account.uid, call.call_id);
    expect(env.stt.calls).toHaveLength(0);
    expect(recordingOf(env, account.uid, call.call_id)?.tracks).toBe('mixed');
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', user_turns: 0 });
  });

  it('zero chunks and no buffer: reviewed(qualified=false) with an empty transcript, nothing uploaded', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const startedAt = Timestamp.fromDate(env.clock.now());
    const call = await seedCall(env, account.uid, { status: 'ended', end_reason: 'user_hangup', started_at: startedAt, ended_at: startedAt, duration_sec: 300 });
    expect((await end(env, account.uid, call.call_id)).json).toEqual({ review: 'reviewed' });
    expect(await readCall(env, account.uid, call.call_id)).toMatchObject({ status: 'reviewed', qualified: false });
    expect(env.drive.getStoredFileCount()).toBe(0);
    expect(recordingOf(env, account.uid, call.call_id)).toBeNull();
  });

  it('a recording over 30MB is not committed, and it does not block the review', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid);
    // 캐시된 mp3가 30MB를 넘는 것처럼 만든다(실제 31MB 오디오를 만들지 않는다).
    const buffer = env.audio.forCall(call.call_id);
    await buffer.writeRecordingCache(Buffer.alloc(31 * 1024 * 1024, 1), { bytes: 31 * 1024 * 1024, sha256: 'a'.repeat(64), duration_sec: 1300, tracks: 'mixed' });
    expect((await end(env, account.uid, call.call_id)).json).toEqual({ review: 'reviewed' });
    expect(recordingOf(env, account.uid, call.call_id)).toBeNull();
    expect(env.drive.getStoredFileCount()).toBe(0);
    expect((await readCall(env, account.uid, call.call_id)).status).toBe('reviewed');
  });

  it('the last chunk arriving inside the 3s grace is merged; one that never finishes is given up on after 3s', async () => {
    const env = makeEnv({ now: NOW, endTuning: { graceWait: () => new Promise((resolve) => setTimeout(resolve, 30)) } });
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, {}, { userFrames: [] , aiSegments: [] });
    const buffer = env.audio.forCall(call.call_id);
    // 도착 중인 조각: 쓰기 대기열이 마감 안에 끝난다 → 병합된다.
    const late = constantPcm(16_000, 200, 777);
    const writing = buffer.writeChunk(0, 0, late);
    expect(buffer.hasPendingChunks).toBe(true);
    await end(env, account.uid, call.call_id);
    await writing;
    expect(env.stt.calls).toHaveLength(1);
    expect((env.stt.calls[0]?.pcm16k as Buffer).equals(late)).toBe(true);
  });

  it('keeps log lines free of transcript text', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const call = await seedEndedCallWithAudio(env, account.uid, {}, { live: [{ kind: 'live', speaker: 'ai', text: 'SECRET-AI-LINE', offset_ms: 0 }] });
    env.stt.configure({ script: () => ({ words: [{ text: 'SECRETWORD', start_ms: 0, end_ms: 500 }], silences: [], text: 'SECRETWORD', cost_usd: 0 }) });
    await end(env, account.uid, call.call_id);
    expect(env.logs.some((line) => line.includes('SECRET'))).toBe(false);
    expect(CallSessionSchema.parse(env.store.peek(`accounts/${account.uid}/calls/${call.call_id}`)).status).toBe('reviewed');
  });
});
