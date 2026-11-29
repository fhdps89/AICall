import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import { DATA_DIR, type LectureMistakeInput, type LectureState } from '../server/lecture.ts';
import {
  buildFeedToday,
  clearPreviousInputsCache,
  ensureTodayLecture,
  loadPreviousLectureInputs,
  maybeAutoRegenerateToday,
  selectNewMistakes,
  shouldAutoRegenerate,
  type FeedSyncState,
} from '../server/feed.ts';

// PR-14 (11/30 incident): no call since the last lecture = no morning lecture. A feed sync can be days old and a
// cold-start server has no local lecture files, so the previous lecture's input comes from the Firestore days backup.

const ai = {} as GoogleGenAI;
const DATE = '2026-11-30';
const AT_0523_KST = Date.parse('2026-11-29T20:23:00.000Z'); // 2026-11-30 05:23 KST, the incident's first GET

let seq = 0;
function fresh(name: string) {
  seq += 1;
  return { uid: `test_nocall_${name}_${process.pid}_${seq}`, secret: `${name}${seq}`.padEnd(48, 'n') };
}

function cleanup(uid: string) {
  fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
}

function feedState(who: { uid: string; secret: string }, overrides: Partial<FeedSyncState> = {}): FeedSyncState {
  return {
    uid: who.uid,
    secret: who.secret,
    quizCount: 0,
    newMistakes: [],
    reviewMistakes: [],
    syncedAt: '2026-11-27T11:00:00.000Z',
    ...overrides,
  };
}

function mistake(id: string, createdAt?: string): LectureMistakeInput {
  return { id, myPhrase: `my ${id}`, naturalPhrase: `natural ${id}`, ...(createdAt ? { createdAt } : {}) };
}

/** A previous lecture as the Firestore days backup returns it. */
function backupOf(uid: string, date: string, overrides: Partial<LectureState> = {}): LectureState {
  return {
    uid,
    date,
    status: 'ready',
    title: '제목',
    script: [{ speaker: 'A', text: 'x' }] as any,
    newMistakeIds: ['m1'],
    reviewMistakeIds: [],
    inputNewIds: ['m1'],
    inputReviewIds: [],
    inputLatestCreatedAt: '2026-11-27T10:00:00.000Z',
    ttsEngine: 'gemini',
    createdAt: '2026-11-28T21:06:00.000Z',
    updatedAt: '2026-11-28T21:06:00.000Z',
    ...overrides,
  };
}

interface Harness {
  calls: string[];
  started: Array<{ newList: LectureMistakeInput[]; reviewList: LectureMistakeInput[] }>;
  get(st: FeedSyncState, now?: number): Promise<ReturnType<typeof buildFeedToday>>;
}

/** What GET /feed/:secret/today.json does: ensure, previous inputs (async), then the synchronous build. */
function harness(backups: Record<string, LectureState | Error | null>): Harness {
  const calls: string[] = [];
  const started: Harness['started'] = [];
  const loadBackup = async (_secret: string, date: string): Promise<LectureState | null> => {
    calls.push(date);
    const hit = backups[date];
    if (hit instanceof Error) throw hit;
    return hit ?? null;
  };
  return {
    calls,
    started,
    async get(st, now = AT_0523_KST) {
      let skipStart = false;
      let previousInputs;
      try {
        await ensureTodayLecture(ai, st, DATE, { loadBackup, now, genRemote: null });
        previousInputs = await loadPreviousLectureInputs(st, DATE, { loadBackup, now });
      } catch {
        skipStart = true;
      }
      return buildFeedToday(ai, st, 'https://example.test', {
        date: DATE,
        now,
        skipStart,
        previousInputs,
        genRemote: null,
        segStore: null,
        startJob: ((_ai: any, u: string, d: string, newList: LectureMistakeInput[], reviewList: LectureMistakeInput[]) => {
          started.push({ newList, reviewList });
          return { ...backupOf(u, d), status: 'generating', script: undefined } as LectureState;
        }) as any,
      });
    },
  };
}

test('a) cold-start server (no local lecture files) + days-old sync whose new mistake the last lecture already used -> no start, nothing', async () => {
  const who = fresh('a');
  clearPreviousInputsCache();
  try {
    const h = harness({ '2026-11-29': backupOf(who.uid, '2026-11-29') });
    const st = feedState(who, { newMistakes: [mistake('m1', '2026-11-27T10:00:00.000Z')] });
    const out = await h.get(st);
    assert.equal(h.started.length, 0);
    assert.equal(out.status, 'nothing');

    // not in the previous ids either, but made before the previous lecture's input time -> still not new
    const h2 = harness({ '2026-11-29': backupOf(who.uid, '2026-11-29') });
    clearPreviousInputsCache();
    const out2 = await h2.get(feedState(who, { newMistakes: [mistake('m0', '2026-11-26T10:00:00.000Z')] }));
    assert.equal(h2.started.length, 0);
    assert.equal(out2.status, 'nothing');
  } finally {
    cleanup(who.uid);
  }
});

test('b) same condition with review mistakes only -> no start, nothing', async () => {
  const who = fresh('b');
  clearPreviousInputsCache();
  try {
    const h = harness({ '2026-11-29': backupOf(who.uid, '2026-11-29') });
    const st = feedState(who, { newMistakes: [], reviewMistakes: [mistake('r1', '2026-11-20T00:00:00.000Z')] });
    const out = await h.get(st);
    assert.equal(h.started.length, 0);
    assert.equal(out.status, 'nothing');

    // review plus a new mistake the last lecture used: still nothing
    const h2 = harness({ '2026-11-29': backupOf(who.uid, '2026-11-29') });
    clearPreviousInputsCache();
    const out2 = await h2.get(
      feedState(who, { newMistakes: [mistake('m1', '2026-11-27T10:00:00.000Z')], reviewMistakes: [mistake('r1')] })
    );
    assert.equal(h2.started.length, 0);
    assert.equal(out2.status, 'nothing');
  } finally {
    cleanup(who.uid);
  }
});

test('c) no backup at all: a new mistake from 3 days ago is not new, one from yesterday evening (KST) starts', async () => {
  const who = fresh('c');
  clearPreviousInputsCache();
  try {
    const old = harness({});
    const out = await old.get(feedState(who, { newMistakes: [mistake('o1', '2026-11-27T10:00:00.000Z')] }));
    assert.equal(old.started.length, 0);
    assert.equal(out.status, 'nothing');
    // the day before yesterday 23:59 KST is before yesterday 00:00 KST
    assert.deepEqual(
      selectNewMistakes([mistake('edge', '2026-11-28T14:59:59.000Z')], DATE, { ids: [], carryIds: [], inputAt: null }),
      []
    );

    clearPreviousInputsCache();
    const evening = harness({});
    const out2 = await evening.get(
      feedState(who, { newMistakes: [mistake('y1', '2026-11-29T11:00:00.000Z')] }) // 2026-11-29 20:00 KST
    );
    assert.equal(evening.started.length, 1);
    assert.deepEqual(evening.started[0].newList.map((m) => m.id), ['y1']);
    assert.equal(out2.status, 'generating');
  } finally {
    cleanup(who.uid);
  }
});

test('d) a mistake after the previous lecture input plus a review mistake -> both go in and the lecture starts', async () => {
  const who = fresh('d');
  clearPreviousInputsCache();
  try {
    const h = harness({ '2026-11-29': backupOf(who.uid, '2026-11-29') });
    const st = feedState(who, {
      newMistakes: [mistake('m1', '2026-11-27T10:00:00.000Z'), mistake('m2', '2026-11-29T09:00:00.000Z')],
      reviewMistakes: [mistake('r1', '2026-11-20T00:00:00.000Z')],
    });
    const out = await h.get(st);
    assert.equal(h.started.length, 1);
    assert.deepEqual(h.started[0].newList.map((m) => m.id), ['m2']);
    assert.deepEqual(h.started[0].reviewList.map((m) => m.id), ['r1']);
    assert.equal(out.status, 'generating');
  } finally {
    cleanup(who.uid);
  }
});

test('d2) the most recent backup within 7 days is the previous lecture, createdAt stands in for a missing inputLatestCreatedAt', async () => {
  const who = fresh('d2');
  clearPreviousInputsCache();
  try {
    const h = harness({
      '2026-11-27': backupOf(who.uid, '2026-11-27', { inputNewIds: ['old'], newMistakeIds: ['old'] }),
      '2026-11-28': backupOf(who.uid, '2026-11-28', {
        inputLatestCreatedAt: undefined,
        createdAt: '2026-11-27T21:00:00.000Z',
        inputNewIds: ['m1'],
      }),
    });
    const prev = await loadPreviousLectureInputs(feedState(who), DATE, { loadBackup: async (_s, d) => (h.calls.push(d), ({
      '2026-11-27': backupOf(who.uid, '2026-11-27', { inputNewIds: ['old'], newMistakeIds: ['old'] }),
      '2026-11-28': backupOf(who.uid, '2026-11-28', { inputLatestCreatedAt: undefined, createdAt: '2026-11-27T21:00:00.000Z' }),
    } as Record<string, LectureState>)[d] ?? null) });
    assert.deepEqual(h.calls, ['2026-11-29', '2026-11-28'], 'newest first, stops at the first lecture found');
    assert.equal(prev.inputAt, '2026-11-27T21:00:00.000Z');
    assert.deepEqual(prev.ids, ['m1']);
  } finally {
    cleanup(who.uid);
  }
});

test('e) the backup read throws -> nothing starts (fail-closed) and the failure is not cached', async () => {
  const who = fresh('e');
  clearPreviousInputsCache();
  try {
    const backups: Record<string, LectureState | Error | null> = { '2026-11-29': new Error('Firestore 503') };
    const h = harness(backups);
    const st = feedState(who, { newMistakes: [mistake('y1', '2026-11-29T11:00:00.000Z')] });
    const out = await h.get(st);
    assert.equal(h.started.length, 0);
    assert.equal(out.status, 'nothing');

    // the backup recovers: the next GET reads again and starts
    backups['2026-11-29'] = null;
    const out2 = await h.get(st);
    assert.equal(h.started.length, 1);
    assert.equal(out2.status, 'generating');
  } finally {
    cleanup(who.uid);
  }
});

test('f) previous inputs are read once per secret and date: a second GET adds no loadLectureBackup call', async () => {
  const who = fresh('f');
  clearPreviousInputsCache();
  try {
    const h = harness({});
    const st = feedState(who, { newMistakes: [mistake('o1', '2026-11-20T10:00:00.000Z')] });
    await h.get(st);
    const afterFirst = h.calls.filter((d) => d !== DATE).length;
    assert.equal(afterFirst, 7, 'no previous lecture: the 7 days before the date are read once');
    await h.get(st);
    await h.get(st, AT_0523_KST + 600_000);
    assert.equal(h.calls.filter((d) => d !== DATE).length, afterFirst);

    // concurrent callers share one read
    const other = fresh('f2');
    const loads: string[] = [];
    const loadBackup = async (_s: string, d: string) => (loads.push(d), null);
    await Promise.all([
      loadPreviousLectureInputs(feedState(other), DATE, { loadBackup }),
      loadPreviousLectureInputs(feedState(other), DATE, { loadBackup }),
    ]);
    assert.equal(loads.length, 7);
    // the next day is a different entry
    await loadPreviousLectureInputs(feedState(other), '2026-12-01', { loadBackup });
    assert.equal(loads.length, 14);
  } finally {
    cleanup(who.uid);
  }
});

test('g) auto-regeneration never force-restarts from an old or undated mistake, and still does for a really new one', () => {
  const who = fresh('g');
  const dir = path.join(DATA_DIR, 'lectures', who.uid);
  const at0600Kst = Date.parse('2026-11-29T21:00:00.000Z');
  try {
    const todayLecture = backupOf(who.uid, DATE, {
      createdAt: '2026-11-29T20:10:00.000Z',
      inputNewIds: ['n1'],
      newMistakeIds: ['n1'],
      inputLatestCreatedAt: '2026-11-29T09:00:00.000Z',
    });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${DATE}.json`), JSON.stringify(todayLecture));
    const previousInputs = { ids: ['m1'], carryIds: [], inputAt: '2026-11-27T10:00:00.000Z' };
    const syncedAt = '2026-11-29T20:50:00.000Z';
    let starts = 0;
    const startJob = (() => {
      starts += 1;
      return { ...todayLecture, status: 'generating' };
    }) as any;

    for (const stale of [mistake('s1', '2026-11-20T10:00:00.000Z'), mistake('s2', '2026-11-27T09:00:00.000Z'), mistake('s3'), mistake('s4', 'not a date')]) {
      const st = feedState(who, { syncedAt, newMistakes: [stale], reviewMistakes: [mistake('r1')] });
      assert.equal(shouldAutoRegenerate(todayLecture, st, at0600Kst, previousInputs), false, stale.id);
      assert.equal(maybeAutoRegenerateToday(ai, st, DATE, { now: at0600Kst, startJob, previousInputs }), false, stale.id);
    }
    assert.equal(starts, 0);

    const really = feedState(who, { syncedAt, newMistakes: [mistake('s1', '2026-11-20T10:00:00.000Z'), mistake('fresh', '2026-11-29T12:00:00.000Z')] });
    assert.equal(shouldAutoRegenerate(todayLecture, really, at0600Kst, previousInputs), true);
    assert.equal(maybeAutoRegenerateToday(ai, really, DATE, { now: at0600Kst, startJob, previousInputs, genRemote: null, segStore: null }), true);
    assert.equal(starts, 1);
  } finally {
    cleanup(who.uid);
  }
});

test('selectNewMistakes: undated or unparsable createdAt is never new; LG-11 carry ids come along only next to a really new one', () => {
  const prev = { ids: ['used'], carryIds: ['cut'], inputAt: '2026-11-28T00:00:00.000Z' };
  const list = [
    mistake('used', '2026-11-29T00:00:00.000Z'),
    mistake('cut', '2026-11-27T00:00:00.000Z'),
    mistake('undated'),
    mistake('bad', 'yesterday'),
    mistake('at', '2026-11-28T00:00:00.000Z'),
    mistake('new', '2026-11-28T00:00:01.000Z'),
  ];
  assert.deepEqual(selectNewMistakes(list, DATE, prev).map((m) => m.id), ['cut', 'new']);
  assert.deepEqual(selectNewMistakes(list.filter((m) => m.id !== 'new'), DATE, prev), [], 'a carried id alone starts nothing');
  assert.deepEqual(selectNewMistakes([], DATE, prev), []);
  // an unusable input time falls back to yesterday 00:00 KST
  assert.deepEqual(
    selectNewMistakes([mistake('a', '2026-11-28T15:00:01.000Z'), mistake('b', '2026-11-28T15:00:00.000Z')], DATE, { ids: [], carryIds: [], inputAt: 'nope' }).map((m) => m.id),
    ['a']
  );
});
