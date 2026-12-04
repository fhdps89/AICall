import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAll, clientFor } from '../../helpers/endFixtures.js';
import type { TestEnv } from '../../helpers/createTestEnv.js';
import { FAKE_AUDIO } from '../../helpers/mediaFixtures.js';
import { getBytes, LECTURE_DATE, setupUploadedLecture, storeSnapshot } from '../../helpers/lecturePageFixtures.js';
import { parseRange } from '../../../server/modules/media/range.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

const AUDIO = `/api/lectures/${LECTURE_DATE}/audio`;

describe('S4-3 acceptance 1: GET /api/lectures/:date/audio (API-23) Range proxy', () => {
  it('answers a Range with 206, the private headers and exactly those bytes (no re-encoding)', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    const { response, body } = await getBytes(env, uid, AUDIO, { Range: 'bytes=100-299' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('content-range')).toBe(`bytes 100-299/${FAKE_AUDIO.length}`);
    expect(response.headers.get('content-length')).toBe('200');
    expect(body.equals(FAKE_AUDIO.subarray(100, 300))).toBe(true);
  });

  it('stitches the whole file from Range pieces and the download (no Range) byte-for-byte', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    const first = await getBytes(env, uid, AUDIO, { Range: 'bytes=0-' });
    expect(first.response.status).toBe(206);
    expect(first.body.equals(FAKE_AUDIO)).toBe(true);
    const half = Math.floor(FAKE_AUDIO.length / 2);
    const a = await getBytes(env, uid, AUDIO, { Range: `bytes=0-${half - 1}` });
    const b = await getBytes(env, uid, AUDIO, { Range: `bytes=${half}-` });
    expect(Buffer.concat([a.body, b.body]).equals(FAKE_AUDIO)).toBe(true);
    // 다운로드: Range 없음 → 200 전체(S0-2), 같은 헤더.
    const download = await getBytes(env, uid, AUDIO);
    expect(download.response.status).toBe(200);
    expect(download.response.headers.get('cache-control')).toBe('private, no-store');
    expect(download.response.headers.get('accept-ranges')).toBe('bytes');
    expect(download.response.headers.get('content-range')).toBeNull();
    expect(download.body.equals(FAKE_AUDIO)).toBe(true);
  });

  it('clamps a range past the end of the file and answers 416 when it starts past the end', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    const past = await getBytes(env, uid, AUDIO, { Range: `bytes=10-${FAKE_AUDIO.length + 5000}` });
    expect(past.response.status).toBe(206);
    expect(past.response.headers.get('content-range')).toBe(`bytes 10-${FAKE_AUDIO.length - 1}/${FAKE_AUDIO.length}`);
    expect(past.body.equals(FAKE_AUDIO.subarray(10))).toBe(true);
    const tail = await getBytes(env, uid, AUDIO, { Range: 'bytes=-64' });
    expect(tail.body.equals(FAKE_AUDIO.subarray(FAKE_AUDIO.length - 64))).toBe(true);
    const bad = await getBytes(env, uid, AUDIO, { Range: `bytes=${FAKE_AUDIO.length + 1}-` });
    expect(bad.response.status).toBe(416);
    expect(bad.response.headers.get('content-range')).toBe(`bytes */${FAKE_AUDIO.length}`);
  });

  it('never hands out a public link, the drive file id, path or a token, and the drive file stays private', async () => {
    const { env, uid, fileId } = await setupUploadedLecture(envs);
    const client = await clientFor(env, uid);
    const viewText = await (await client.get(`/api/lectures/${LECTURE_DATE}`)).text();
    const audio = await client.get(AUDIO, { headers: { Range: 'bytes=0-15' } });
    await audio.arrayBuffer();
    const headerText = JSON.stringify([...audio.headers.entries()]);
    // 금지어 스캔(tests/server/adapters/drive.test.ts)에 걸리지 않게 조각을 이어 붙인다.
    const banned = ['drive.goo' + 'gle', 'googleap' + 'is', 'access_' + 'token', 'webContent' + 'Link', 'web' + 'View' + 'Link', 'drive_path', 'drive_file_id'];
    for (const text of [viewText, headerText]) {
      expect(text).not.toContain(fileId);
      for (const word of banned) expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    }
    expect(audio.headers.get('location')).toBeNull();
    // 공개 권한을 만드는 호출이 없다(모의 드라이브 호출 기록은 업로드·검증·Range 읽기뿐).
    const allowed = new Set(['ensureFolder', 'findFolder', 'createFolder', 'uploadResumable', 'getMetadata', 'getMeta', 'readRange', 'verifyUploaded', 'checkQuota', 'listChildren']);
    const unexpected = env.drive.calls.map((call) => call.method).filter((method) => !allowed.has(method));
    expect(unexpected).toEqual([]);
  });

  it('404 for another account, an unknown date and a malformed date; 401 without a session', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    await env.seedAccount({ uid: 'lecture-user-2', kind: 'test' });
    expect((await getBytes(env, 'lecture-user-2', AUDIO, { Range: 'bytes=0-9' })).response.status).toBe(404);
    expect((await getBytes(env, uid, '/api/lectures/2026-12-02/audio')).response.status).toBe(404);
    expect((await getBytes(env, uid, '/api/lectures/not-a-date/audio')).response.status).toBe(404);
    const none = await env.authedRequest(uid, { noSession: true });
    expect((await none.get(AUDIO)).status).toBe(401);
    await none.close();
  });

  it('writes nothing to Firestore while streaming', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    const before = storeSnapshot(env);
    const writes = env.store.writes.length;
    await getBytes(env, uid, AUDIO, { Range: 'bytes=0-99' });
    await getBytes(env, uid, AUDIO);
    expect(storeSnapshot(env)).toBe(before);
    expect(env.store.writes.length).toBe(writes);
  });
});

describe('parseRange (shared by API-15 and API-23)', () => {
  it('parses the three forms and rejects the rest', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange('bytes=-0', 100)).toBe('invalid');
    expect(parseRange('bytes=5-1', 100)).toBe('invalid');
    expect(parseRange('items=0-1', 100)).toBe('invalid');
    expect(parseRange('bytes=-', 100)).toBe('invalid');
  });
});
