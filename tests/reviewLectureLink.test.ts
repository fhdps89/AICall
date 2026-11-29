import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDeliveredWith, completeLectureWith, sanitizeDelivered } from '../src/services/lecture/lectureComplete.ts';
import { syncFeedWith } from '../src/services/feed/feedService.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('ReviewModal and App do not call startLecture on the review-to-lecture path', () => {
  const reviewModalSrc = fs.readFileSync(path.join(rootDir, 'src/ui/review/ReviewModal.tsx'), 'utf-8');
  const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf-8');

  assert.equal(/\bstartLecture\b/.test(reviewModalSrc), false);
  assert.equal(/\bstartLecture\b/.test(appSrc), false);
});

// ---- PR-10 (X-07): a lecture delivered to Telegram counts as heard on the next app sync ----

const DATE = '2026-11-29';
const CREATED = '2026-11-28T20:10:00.000Z';

type AppDoc = { status?: string; createdAt?: string; listenedAt?: string | null; reviewMistakeIds?: string[] };

/** App side in memory: lecture docs with an atomic listenedAt claim (like completeLecture's transaction) and promotions. */
function makeApp(docs: Record<string, AppDoc>, opts: { qa?: boolean; getThrows?: boolean } = {}) {
  const promoted: string[] = [];
  const claims: string[] = [];
  const deps = {
    getLecture: async (_uid: string, date: string) => {
      if (opts.getThrows) throw new Error('read failed');
      await Promise.resolve();
      return docs[date] ? { date, ...docs[date] } : null;
    },
    complete: (uid: string, lecture: any) =>
      completeLectureWith(
        {
          claimListened: async (_u, date) => {
            await Promise.resolve();
            if (docs[date]?.listenedAt) return false;
            docs[date].listenedAt = 'claimed';
            claims.push(date);
            return true;
          },
          advanceMistake: async (_u, id) => {
            promoted.push(id);
          },
        },
        uid,
        { date: lecture.date, listenedAt: lecture.listenedAt, reviewMistakeIds: lecture.reviewMistakeIds }
      ),
    isQa: () => Boolean(opts.qa),
  };
  return { deps, promoted, claims, docs };
}

function feedSyncDeps(app: ReturnType<typeof makeApp>, delivered: unknown, extra: Record<string, unknown> = {}) {
  return {
    ensureFeedSecret: async () => 'cur-secret',
    getUserMistakes: async () => [],
    pickLectureMistakes: async () => ({ newMistakes: [], reviewMistakes: [] }),
    authJson: async () => ({ ok: true, backedUp: true, deletedPrevious: false, delivered }),
    today: () => DATE,
    applyDelivered: (uid: string, d: unknown) => applyDeliveredWith(app.deps, uid, d),
    ...extra,
  };
}

const deliveredItem = { date: DATE, createdAt: CREATED, reviewMistakeIds: ['r1', 'r2'] };

test('X-07: delivered on sync promotes the review mistakes once; the second sync promotes nothing', async () => {
  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, listenedAt: null, reviewMistakeIds: ['r1', 'r2'] } });
  await syncFeedWith(feedSyncDeps(app, [deliveredItem]) as any, 'u1');
  assert.deepEqual(app.promoted, ['r1', 'r2']);
  assert.deepEqual(app.claims, [DATE]);
  await syncFeedWith(feedSyncDeps(app, [deliveredItem]) as any, 'u1');
  await syncFeedWith(feedSyncDeps(app, [deliveredItem]) as any, 'u1');
  assert.deepEqual(app.promoted, ['r1', 'r2']);
  assert.deepEqual(app.claims, [DATE]);
});

test('X-07: two syncs at once (home + after review) still promote once', async () => {
  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, reviewMistakeIds: ['r1'] } });
  await Promise.all([
    syncFeedWith(feedSyncDeps(app, [deliveredItem]) as any, 'u1'),
    syncFeedWith(feedSyncDeps(app, [deliveredItem]) as any, 'u1'),
  ]);
  assert.deepEqual(app.promoted, ['r1']);
});

test('X-07: a lecture already listened in the app (or listened on Telegram first, then in the app) promotes nothing', async () => {
  const heard = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, listenedAt: '2026-11-29T01:00:00.000Z', reviewMistakeIds: ['r1'] } });
  const r = await applyDeliveredWith(heard.deps, 'u1', [deliveredItem]);
  assert.deepEqual(r, { completed: [], promoted: 0, skipped: [{ date: DATE, reason: 'already_listened' }] });
  assert.deepEqual(heard.promoted, []);

  // delivered promoted first; then the user taps 「강의 완료」 on the stale in-memory doc: the claim refuses
  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, listenedAt: null, reviewMistakeIds: ['r1'] } });
  await applyDeliveredWith(app.deps, 'u1', [deliveredItem]);
  assert.equal(await app.deps.complete('u1', { date: DATE, listenedAt: null, reviewMistakeIds: ['r1'] }), 0);
  assert.deepEqual(app.promoted, ['r1']);
});

test('X-07: QA mode promotes nothing and claims nothing', async () => {
  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, listenedAt: null, reviewMistakeIds: ['r1'] } }, { qa: true });
  const r = await applyDeliveredWith(app.deps, 'u1', [deliveredItem]);
  assert.deepEqual(r.skipped, [{ date: DATE, reason: 'qa' }]);
  assert.deepEqual(app.promoted, []);
  assert.deepEqual(app.claims, []);
  assert.equal(app.docs[DATE].listenedAt, null);
});

test('X-07: no app document, another version, or a lecture that is not ready is skipped (no double promotion risk), and retried later', async () => {
  const app = makeApp({
    '2026-11-28': { status: 'ready', createdAt: '2026-11-27T20:00:00.000Z', reviewMistakeIds: ['x'] },
    '2026-11-27': { status: 'generating', createdAt: '2026-11-26T20:00:00.000Z', reviewMistakeIds: ['y'] },
  });
  const items = [
    deliveredItem, // no document for today yet
    { date: '2026-11-28', createdAt: '2026-11-27T21:00:00.000Z', reviewMistakeIds: ['x'] }, // app holds another version
    { date: '2026-11-27', createdAt: '2026-11-26T20:00:00.000Z', reviewMistakeIds: ['y'] },
  ];
  const r = await applyDeliveredWith(app.deps, 'u1', items);
  assert.deepEqual(r.skipped, [
    { date: DATE, reason: 'no_app_lecture' },
    { date: '2026-11-28', reason: 'version_mismatch' },
    { date: '2026-11-27', reason: 'not_ready' },
  ]);
  assert.deepEqual(app.promoted, []);
  assert.deepEqual(app.claims, []);
  // the app's document for today appears later (same version): the next sync promotes once
  app.docs[DATE] = { status: 'ready', createdAt: CREATED, listenedAt: null, reviewMistakeIds: ['r1', 'r2'] };
  const later = await applyDeliveredWith(app.deps, 'u1', [deliveredItem]);
  assert.equal(later.promoted, 2);
});

test('X-07: promotion follows the app document\'s ids of the matching version, not ids sent by the server alone', async () => {
  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, listenedAt: null, reviewMistakeIds: ['r1'] } });
  await applyDeliveredWith(app.deps, 'u1', [{ ...deliveredItem, reviewMistakeIds: ['r1', 'forged'] }]);
  assert.deepEqual(app.promoted, ['r1']);
});

test('X-07: a failing read or apply never fails the feed sync; malformed delivered is ignored', async () => {
  const bad = makeApp({}, { getThrows: true });
  const r = await applyDeliveredWith(bad.deps, 'u1', [deliveredItem]);
  assert.deepEqual(r.skipped, [{ date: DATE, reason: 'error' }]);

  const app = makeApp({ [DATE]: { status: 'ready', createdAt: CREATED, reviewMistakeIds: ['r1'] } });
  const throwing = feedSyncDeps(app, [deliveredItem], {
    applyDelivered: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(await syncFeedWith(throwing as any, 'u1'), 'cur-secret');

  assert.deepEqual(sanitizeDelivered(undefined), []);
  assert.deepEqual(sanitizeDelivered('x'), []);
  assert.deepEqual(
    sanitizeDelivered([null, 3, { date: 'bad', createdAt: CREATED }, { date: DATE }, { date: DATE, createdAt: CREATED, reviewMistakeIds: ['a', 5, ''] }]),
    [{ date: DATE, createdAt: CREATED, reviewMistakeIds: ['a'] }]
  );
  // a server without the field (older deploy) or an empty list leaves the sync untouched
  const calls: unknown[] = [];
  const plain = feedSyncDeps(app, undefined, { applyDelivered: async (...a: unknown[]) => void calls.push(a) });
  await syncFeedWith(plain as any, 'u1');
  await syncFeedWith(feedSyncDeps(app, [], { applyDelivered: async (...a: unknown[]) => void calls.push(a) }) as any, 'u1');
  assert.deepEqual(calls, []);
});

test('X-07 wiring: the app sync applies delivered through completeLecture with QA mode off-limits', () => {
  const feedSrc = fs.readFileSync(path.join(rootDir, 'src/services/feed/feedService.ts'), 'utf-8');
  const lectureSrc = fs.readFileSync(path.join(rootDir, 'src/services/lecture/lectureService.ts'), 'utf-8');
  assert.match(feedSrc, /applyDelivered: applyDeliveredLectures/);
  assert.match(lectureSrc, /export async function applyDeliveredLectures/);
  assert.match(lectureSrc, /complete: \(userId, lecture\) => completeLecture\(userId, lecture as LectureDoc\)/);
  assert.match(lectureSrc, /isQa: isQaMode/);
});
