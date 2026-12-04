import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { createValidated } from '../../../server/lib/firestore.js';
import { DailyLectureSchema } from '../../../server/lib/schema/index.js';
import { lectureDocPath } from '../../../server/modules/media/paths.js';
import type { LectureViewResponse } from '../../../shared/types/api.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { clientFor, closeAll } from '../../helpers/endFixtures.js';
import { lectureDoc, seedJob } from '../../helpers/lectureFixtures.js';
import { lastRequestLog, LECTURE_DATE, LECTURE_NOW, setupUploadedLecture, storeSnapshot } from '../../helpers/lecturePageFixtures.js';
import { makeDrive, makeLecture } from '../../helpers/mediaFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BASE = `/api/lectures/${LECTURE_DATE}`;
const EVENTS = [
  ['open', 'opened_at'],
  ['play', 'played_at'],
  ['complete', 'completed_at'],
  ['download', 'downloaded_at'],
] as const;

async function bareEnv(): Promise<{ env: TestEnv; uid: string }> {
  const env = createTestEnv({ now: LECTURE_NOW, drive: makeDrive() });
  envs.push(env);
  const uid = 'lecture-user-1';
  await env.seedAccount({ uid, kind: 'test' });
  return { env, uid };
}

const lectureWrites = (env: TestEnv, uid: string): number =>
  env.store.writes.filter((write) => write.path === lectureDocPath(uid, LECTURE_DATE)).length;

describe('S4-3 acceptance 2: the four view events are recorded once, by the server API only', () => {
  it.each(EVENTS)('POST %s records the first time once; the second call writes 0 and keeps the first time', async (event, field) => {
    const { env, uid } = await setupUploadedLecture(envs);
    const client = await clientFor(env, uid);
    const before = lectureWrites(env, uid);
    const first = await client.post(`${BASE}/${event}`, {});
    expect(first.status).toBe(204);
    expect(lectureWrites(env, uid)).toBe(before + 1);
    expect(lastRequestLog(env).fs_writes).toBe(1);
    const firstAt = (lectureDoc(env, uid, LECTURE_DATE)?.[field] as Timestamp).toMillis();
    expect(firstAt).toBe(env.clock.now().getTime());

    env.clock.advanceBy(60_000);
    const writesAfterFirst = env.store.writes.length;
    const second = await client.post(`${BASE}/${event}`, {});
    expect(second.status).toBe(204);
    expect(env.store.writes.length).toBe(writesAfterFirst);
    expect(lastRequestLog(env).fs_writes).toBe(0);
    expect((lectureDoc(env, uid, LECTURE_DATE)?.[field] as Timestamp).toMillis()).toBe(firstAt);
    // 다른 이벤트 필드는 건드리지 않는다.
    for (const [, other] of EVENTS) {
      if (other !== field) expect(lectureDoc(env, uid, LECTURE_DATE)?.[other]).toBeNull();
    }
  });

  it('404 with no lecture (no write), 404 for an unknown event route, 400 for a non-empty body, CSRF required', async () => {
    const { env, uid } = await bareEnv();
    const client = await clientFor(env, uid);
    const writes = env.store.writes.length;
    for (const [event] of EVENTS) {
      expect((await client.post(`${BASE}/${event}`, {})).status).toBe(404);
    }
    expect(env.store.writes.length).toBe(writes);

    const seeded = await setupUploadedLecture(envs);
    const seededClient = await clientFor(seeded.env, seeded.uid);
    expect((await seededClient.post(`${BASE}/share`, {})).status).toBe(404);
    expect((await seededClient.post(`${BASE}/open`, { at: 'x' })).status).toBe(400);
    const noCsrf = await seeded.env.authedRequest(seeded.uid, { csrf: 'missing' });
    expect((await noCsrf.post(`${BASE}/open`, {})).status).toBe(403);
    await noCsrf.close();
    expect(lectureDoc(seeded.env, seeded.uid, LECTURE_DATE)?.opened_at).toBeNull();
  });

  it("another account's POST is 404 and does not touch the owner's lecture", async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    await env.seedAccount({ uid: 'lecture-user-2', kind: 'test' });
    const other = await clientFor(env, 'lecture-user-2');
    expect((await other.post(`${BASE}/open`, {})).status).toBe(404);
    expect(lectureDoc(env, uid, LECTURE_DATE)?.opened_at).toBeNull();
  });

  it('the client never writes Firestore directly (no write SDK calls under client/src)', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name)) files.push(full);
      }
    };
    walk(path.join(REPO_ROOT, 'client', 'src'));
    expect(files.length).toBeGreaterThan(0);
    const lecturePage = readFileSync(path.join(REPO_ROOT, 'client', 'src', 'pages', 'Lecture.tsx'), 'utf8');
    expect(lecturePage).toContain('/audio');
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\b(setDoc|updateDoc|addDoc|deleteDoc|writeBatch|runTransaction)\b/);
      expect(text, file).not.toMatch(/firebase\/firestore/);
    }
    // 강의 페이지는 통째로 받아 둔 뒤 재생하지 않는다(<audio src>가 Range로 스트리밍).
    expect(lecturePage).not.toMatch(/\.blob\(\)|createObjectURL|arrayBuffer\(\)/);
  });
});

describe('S4-3 acceptance 3: upload or preflight failure shows playable=false', () => {
  it('upload never finished (drive_file_id null): playable=false, script still shown, audio 404', async () => {
    const { env, uid } = await bareEnv();
    await createValidated(env.store, DailyLectureSchema, lectureDocPath(uid, LECTURE_DATE), makeLecture(uid, LECTURE_DATE, {
      quiz_items: [{ mistake_id: 'm1', prompt_ko: 'FAKE_PROMPT_1', expected_phrase: 'FAKE_PHRASE_1' }],
    }));
    const client = await clientFor(env, uid);
    const view = (await (await client.get(BASE)).json()) as LectureViewResponse;
    expect(view).toEqual({
      status: 'ready',
      playable: false,
      script_text: 'FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY',
      quiz_items: [{ prompt_ko: 'FAKE_PROMPT_1', expected_phrase: 'FAKE_PHRASE_1' }],
      version_no: 1,
    });
    expect((await client.get(`${BASE}/audio`)).status).toBe(404);
  });

  it('preflight marked the file unplayable (file id kept): playable=false and audio 404', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    const client = await clientFor(env, uid);
    expect(((await (await client.get(BASE)).json()) as LectureViewResponse).playable).toBe(true);
    // 프리플라이트 최종 실패의 결과 상태(MediaModule이 쓰는 필드): playable=false, 파일은 지우지 않는다.
    await env.store.update(lectureDocPath(uid, LECTURE_DATE), { playable: false });
    expect(((await (await client.get(BASE)).json()) as LectureViewResponse).playable).toBe(false);
    expect((await client.get(`${BASE}/audio`)).status).toBe(404);
  });

  it('expired file: playable=false even if the flag is still true', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    env.clock.advanceBy(15 * 24 * 60 * 60 * 1000);
    const client = await clientFor(env, uid);
    expect(((await (await client.get(BASE)).json()) as LectureViewResponse).playable).toBe(false);
    expect((await client.get(`${BASE}/audio`)).status).toBe(404);
  });
});

describe('S4-3 acceptance 4: GET /api/lectures/:date writes 0 and starts no job', () => {
  it('no lecture, no job → status none; nothing is created', async () => {
    const { env, uid } = await bareEnv();
    const before = storeSnapshot(env);
    const writes = env.store.writes.length;
    const response = await (await clientFor(env, uid)).get(BASE);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ status: 'none', playable: false, quiz_items: [], version_no: 0 });
    expect(env.store.writes.length).toBe(writes);
    expect(storeSnapshot(env)).toBe(before);
    expect(env.store.paths().filter((p) => p.startsWith('lecture_jobs/'))).toHaveLength(0);
    expect(lastRequestLog(env)).toMatchObject({ method: 'GET', fs_writes: 0 });
    expect(env.tts.calls).toHaveLength(0);
  });

  it.each(['pending', 'generating'] as const)('job %s without a lecture → status pending, job untouched', async (status) => {
    const { env, uid } = await bareEnv();
    await seedJob(env, uid, LECTURE_DATE, ['m1'], { status });
    const before = storeSnapshot(env);
    const response = await (await clientFor(env, uid)).get(BASE);
    expect(((await response.json()) as LectureViewResponse).status).toBe('pending');
    expect(storeSnapshot(env)).toBe(before);
    expect(lastRequestLog(env).fs_writes).toBe(0);
  });

  it('failed job without a lecture → status none (GET does not retry it)', async () => {
    const { env, uid } = await bareEnv();
    await seedJob(env, uid, LECTURE_DATE, ['m1'], { status: 'failed' });
    const before = storeSnapshot(env);
    const view = (await (await (await clientFor(env, uid)).get(BASE)).json()) as LectureViewResponse;
    expect(view.status).toBe('none');
    expect(storeSnapshot(env)).toBe(before);
  });

  it('ready lecture → ready/playable; while regenerating → generating and the old version still plays', async () => {
    const { env, uid } = await setupUploadedLecture(envs);
    await seedJob(env, uid, LECTURE_DATE, ['m1'], { status: 'ready', stage: 'done' });
    const client = await clientFor(env, uid);
    const before = storeSnapshot(env);
    const ready = (await (await client.get(BASE)).json()) as LectureViewResponse;
    expect(ready).toMatchObject({ status: 'ready', playable: true, version_no: 1 });
    expect(storeSnapshot(env)).toBe(before);
    // 재생성 중(API-24가 잡을 generating으로 바꾼 상태)에 열람.
    await env.store.update(`lecture_jobs/${uid}_${LECTURE_DATE}`, { status: 'generating', trigger: 'manual_regen', attempt_no: 2 });
    const during = storeSnapshot(env);
    const regen = (await (await client.get(BASE)).json()) as LectureViewResponse;
    expect(regen).toMatchObject({ status: 'generating', playable: true });
    expect(lastRequestLog(env).fs_writes).toBe(0);
    const audio = await client.get(`${BASE}/audio`, { headers: { Range: 'bytes=0-9' } });
    expect(audio.status).toBe(206);
    await audio.arrayBuffer();
    expect(storeSnapshot(env)).toBe(during);
  });

  it('quiz shows 1–3 items without mistake ids; expired file keeps the script', async () => {
    const { env, uid } = await bareEnv();
    const items = [1, 2, 3, 4].map((n) => ({ mistake_id: `m${n}`, prompt_ko: `FAKE_PROMPT_${n}`, expected_phrase: `FAKE_PHRASE_${n}` }));
    await createValidated(env.store, DailyLectureSchema, lectureDocPath(uid, LECTURE_DATE), makeLecture(uid, LECTURE_DATE, { quiz_items: items }));
    const text = await (await (await clientFor(env, uid)).get(BASE)).text();
    const view = JSON.parse(text) as LectureViewResponse;
    expect(view.quiz_items).toHaveLength(3);
    expect(text).not.toContain('mistake_id');
    expect(view.script_text).toBe('FAKE_SCRIPT_TEXT_KEPT_AFTER_EXPIRY');
  });

  it('401 without a session; 404 for a malformed date', async () => {
    const { env, uid } = await bareEnv();
    const none = await env.authedRequest(uid, { noSession: true });
    expect((await none.get(BASE)).status).toBe(401);
    await none.close();
    expect((await (await clientFor(env, uid)).get('/api/lectures/2026-13-40')).status).toBe(404);
  });
});

