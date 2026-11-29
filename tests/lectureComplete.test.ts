import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeLectureWith, type LectureCompleteDeps } from '../src/services/lecture/lectureComplete.ts';

/** In-memory stand-in for the lecture doc: the claim is atomic like a Firestore transaction. */
function makeStore(opts: { failAdvanceFor?: string[]; claimThrows?: boolean } = {}) {
  let listenedAt: string | null = null;
  const promoted: string[] = [];
  const deps: LectureCompleteDeps = {
    claimListened: async () => {
      if (opts.claimThrows) throw new Error('tx failed');
      await Promise.resolve();
      if (listenedAt) return false;
      listenedAt = 'now';
      return true;
    },
    advanceMistake: async (_uid, id) => {
      await Promise.resolve();
      if (opts.failAdvanceFor?.includes(id)) throw new Error('write failed');
      promoted.push(id);
    },
  };
  return { deps, promoted, listened: () => listenedAt };
}

test('NEW-05: rapid double completion promotes each mistake exactly once', async () => {
  const s = makeStore();
  const lecture = { date: '2026-11-29', reviewMistakeIds: ['m1', 'm2'] };
  const [a, b, c] = await Promise.all([
    completeLectureWith(s.deps, 'u', lecture),
    completeLectureWith(s.deps, 'u', lecture),
    completeLectureWith(s.deps, 'u', lecture),
  ]);
  assert.deepEqual([a, b, c].sort(), [0, 0, 2]);
  assert.deepEqual(s.promoted.sort(), ['m1', 'm2']);
});

test('NEW-05: an already listened lecture promotes nothing', async () => {
  const s = makeStore();
  const n = await completeLectureWith(s.deps, 'u', { date: 'd', listenedAt: '2026-11-29T00:00:00Z', reviewMistakeIds: ['m1'] });
  assert.equal(n, 0);
  assert.deepEqual(s.promoted, []);
});

test('NEW-05: partial failure is not retried into a double promotion', async () => {
  const s = makeStore({ failAdvanceFor: ['m2'] });
  const lecture = { date: '2026-11-29', reviewMistakeIds: ['m1', 'm2', 'm3'] };
  assert.equal(await completeLectureWith(s.deps, 'u', lecture), 2);
  assert.deepEqual(s.promoted, ['m1', 'm3']);
  // the user taps again after the failure: the claim is already taken, so m1/m3 are not promoted again
  assert.equal(await completeLectureWith(s.deps, 'u', lecture), 0);
  assert.deepEqual(s.promoted, ['m1', 'm3']);
});

test('NEW-05: when the claim itself fails nothing is promoted and the error surfaces', async () => {
  const s = makeStore({ claimThrows: true });
  await assert.rejects(completeLectureWith(s.deps, 'u', { date: 'd', reviewMistakeIds: ['m1'] }));
  assert.deepEqual(s.promoted, []);
});

test('NEW-05: a repeated id inside one lecture is promoted once', async () => {
  const s = makeStore();
  assert.equal(await completeLectureWith(s.deps, 'u', { date: 'd', reviewMistakeIds: ['m1', 'm1'] }), 1);
});
