import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  lectureAudioPath,
  lectureRebuildInFlight,
  lectureRegenerating,
  lectureStatusPayload,
  readLectureState,
  startLectureAudioRebuild,
  startLectureJob,
  type LectureMistakeInput,
  type LectureScriptItem,
  type LectureState,
} from '../server/lecture.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import {
  FEED_DELIVERY_CUTOFF_MIN,
  buildFeedDiag,
  buildFeedToday,
  maybeAutoRegenerateToday,
  feedDeliveryCutoffMin,
  isAfterFeedDeliveryCutoffKst,
  shouldAutoRegenerate,
  type FeedSyncState,
} from '../server/feed.ts';

const ai = {} as GoogleGenAI;

function uidFor(name: string): string {
  return `test_force_${name}_${process.pid}`;
}

function cleanup(uid: string) {
  fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
}

function onceLatch() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function flushTick() {
  return new Promise<void>((r) => setImmediate(r));
}

const mistakes: LectureMistakeInput[] = [
  { id: 'm1', myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', createdAt: '2026-11-24T00:00:00Z' },
];

const sampleScript: LectureScriptItem[] = [
  {
    mistakeId: 'm1',
    kind: 'new',
    myPhrase: 'I go yesterday',
    naturalPhrase: 'I went yesterday',
    explanation: '과거 시제',
    dialogue: [{ speaker: 'Coach', line: 'I went yesterday.' }],
    meaningKo: '어제 갔다',
    answerEnglish: 'I went yesterday',
  },
];

test('1-2) force aborts a hung job, superseding its writes, onReady, and isCurrent', async () => {
  const uid = uidFor('abort_hung');
  const date = '2026-11-24';
  let firstSignal!: AbortSignal;
  let releaseOld!: () => void;
  let oldWriteResult: boolean | undefined;
  let oldOnReadyCalls = 0;
  let newOnReadyIsCurrent: boolean | undefined;
  const firstStarted = onceLatch();
  const secondReady = onceLatch();
  const oldFinished = onceLatch();

  try {
    const first = startLectureJob(ai, uid, date, mistakes, [], {
      jobTimeoutMs: 5_000,
      runJobFn: async (_ai, state, _n, _r, ctx) => {
        firstSignal = ctx.signal;
        firstStarted.resolve();
        try {
          await new Promise<void>((r) => {
            releaseOld = r;
          });
          state.status = 'ready';
          state.title = 'old-title';
          oldWriteResult = ctx.write(state);
        } finally {
          oldFinished.resolve();
        }
      },
      onReady: () => {
        oldOnReadyCalls += 1;
      },
    });
    await firstStarted.promise;
    assert.equal(firstSignal.aborted, false);

    const second = startLectureJob(ai, uid, date, mistakes, [], {
      force: true,
      runJobFn: async (_ai, state, _n, _r, ctx) => {
        state.status = 'ready';
        state.title = 'new-title';
        state.script = sampleScript;
        state.itemCount = 1;
        ctx.write(state);
      },
      onReady: (_s, isCurrent) => {
        newOnReadyIsCurrent = isCurrent();
        secondReady.resolve();
      },
    });

    assert.notEqual(second.createdAt, first.createdAt);
    assert.equal(firstSignal.aborted, true);
    await secondReady.promise;
    assert.equal(newOnReadyIsCurrent, true);

    releaseOld();
    await oldFinished.promise;
    await flushTick();
    assert.equal(oldWriteResult, false);
    assert.equal(oldOnReadyCalls, 0);
    const final = readLectureState(uid, date);
    assert.equal(final?.status, 'ready');
    assert.equal(final?.title, 'new-title');
  } finally {
    cleanup(uid);
  }
});

test('3) without force, a running job is returned unchanged', async () => {
  const uid = uidFor('reuse_running');
  const date = '2026-11-24';
  let runs = 0;
  let release!: () => void;
  const firstStarted = onceLatch();
  const firstFinished = onceLatch();
  try {
    const first = startLectureJob(ai, uid, date, mistakes, [], {
      jobTimeoutMs: 5_000,
      runJobFn: async () => {
        runs += 1;
        firstStarted.resolve();
        try {
          await new Promise<void>((r) => {
            release = r;
          });
        } finally {
          firstFinished.resolve();
        }
      },
    });
    await firstStarted.promise;
    const second = startLectureJob(ai, uid, date, mistakes, [], {
      runJobFn: async () => {
        runs += 1;
      },
    });
    assert.equal(second.createdAt, first.createdAt);
    assert.equal(runs, 1);
    release();
    await firstFinished.promise;
    await flushTick();
  } finally {
    cleanup(uid);
  }
});

test('4) force while an audio rebuild runs aborts the rebuild and starts generating', async () => {
  const uid = uidFor('abort_rebuild');
  const date = '2026-11-24';
  let rebuildSignal: AbortSignal | undefined;
  let releaseRebuild!: () => void;
  const rebuildStarted = onceLatch();
  const rebuildSettled = onceLatch();
  const forcedReady = onceLatch();
  try {
    startLectureAudioRebuild(
      ai,
      uid,
      date,
      { title: '복구용', script: sampleScript, coachNote: '첫째. 둘째.' },
      {
        synthesizeFn: async (_ai, _e, _t, _two, signal) => {
          rebuildSignal = signal;
          rebuildStarted.resolve();
          try {
            await new Promise<void>((r) => {
              releaseRebuild = r;
            });
            return { data: Buffer.alloc(2400 * 2), rate: 24000 };
          } finally {
            rebuildSettled.resolve();
          }
        },
        encodeFn: async (pcm, rate) => ({ ext: 'wav', mime: 'audio/wav', buffer: wavFromPcm(pcm, rate) }),
      }
    );
    await rebuildStarted.promise;
    assert.ok(lectureRebuildInFlight(uid, date));
    assert.equal(rebuildSignal?.aborted, false);

    const forced = startLectureJob(ai, uid, date, mistakes, [], {
      force: true,
      runJobFn: async (_ai, state, _n, _r, ctx) => {
        await Promise.resolve();
        state.status = 'ready';
        state.title = 'regenerated';
        state.script = sampleScript;
        ctx.write(state);
      },
      onReady: () => {
        forcedReady.resolve();
      },
    });
    assert.equal(forced.status, 'generating');
    assert.equal(rebuildSignal?.aborted, true);
    assert.equal(lectureRebuildInFlight(uid, date), undefined);

    await forcedReady.promise;
    releaseRebuild?.();
    await rebuildSettled.promise;
    await flushTick();
    assert.equal(readLectureState(uid, date)?.title, 'regenerated');
    assert.equal(lectureAudioPath(uid, date), null);
  } finally {
    cleanup(uid);
  }
});

test('5) force with empty inputs on a ready lecture returns the ready lecture unchanged', () => {
  const uid = uidFor('empty_keep_ready');
  const date = '2026-11-24';
  try {
    const dir = path.join(DATA_DIR, 'lectures', uid);
    fs.mkdirSync(dir, { recursive: true });
    const ready: LectureState = {
      uid,
      date,
      status: 'ready',
      title: '기존 강의',
      script: sampleScript,
      newMistakeIds: ['m1'],
      reviewMistakeIds: [],
      ttsEngine: 'gemini',
      createdAt: '2026-11-24T00:00:00Z',
      updatedAt: '2026-11-24T00:00:00Z',
    };
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(ready, null, 2));

    const out = startLectureJob(ai, uid, date, [], [], { force: true });
    assert.equal(out.status, 'ready');
    assert.equal(out.title, '기존 강의');
    assert.equal(readLectureState(uid, date)?.status, 'ready');
  } finally {
    cleanup(uid);
  }
});

test('6) new state stores inputNewIds, inputReviewIds, and inputLatestCreatedAt from sanitized inputs', async () => {
  const uid = uidFor('input_ids');
  const date = '2026-11-24';
  const done = onceLatch();
  try {
    const st = startLectureJob(
      ai,
      uid,
      date,
      [
        { id: 'n1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T01:00:00Z' },
        { id: 'qa', myPhrase: 'x', naturalPhrase: 'y', source: 'qa' } as any,
        { id: 'n2', myPhrase: 'a2', naturalPhrase: 'b2', createdAt: '2026-11-24T03:00:00Z' },
      ],
      [
        { id: 'n1', myPhrase: 'a1', naturalPhrase: 'b1' },
        { id: 'r1', myPhrase: 'c1', naturalPhrase: 'd1', createdAt: '2026-11-20T00:00:00Z' },
        { id: 'r2', myPhrase: 'c2', naturalPhrase: 'd2' },
      ],
      {
        runJobFn: async () => {
          done.resolve();
        },
      }
    );
    assert.deepEqual(st.inputNewIds, ['n1', 'n2']);
    assert.deepEqual(st.inputReviewIds, ['r1']);
    assert.equal(st.inputLatestCreatedAt, '2026-11-24T03:00:00Z');
    await done.promise;
    await flushTick();
  } finally {
    cleanup(uid);
  }
});

test('7) shouldAutoRegenerate enforces 07:30 KST delivery cutoff, deliveredAt lock, and FEED_DELIVERY_CUTOFF_MIN env', () => {
  const uid = uidFor('delivery_cutoff');
  const date = '2026-11-24';
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const kst0729 = Date.parse('2026-11-23T22:29:00.000Z');
  const kst0730 = Date.parse('2026-11-23T22:30:00.000Z');
  const kst0759 = Date.parse('2026-11-23T22:59:00.000Z');
  const kst0800 = Date.parse('2026-11-23T23:00:00.000Z');
  const prevEnv = process.env.FEED_DELIVERY_CUTOFF_MIN;
  delete process.env.FEED_DELIVERY_CUTOFF_MIN;

  const ready: LectureState = {
    uid,
    date,
    status: 'ready',
    title: '기존 강의',
    script: sampleScript,
    newMistakeIds: ['m1'],
    reviewMistakeIds: [],
    inputNewIds: ['m1'],
    inputReviewIds: [],
    ttsEngine: 'gemini',
    createdAt: '2026-11-23T21:00:00.000Z', // 06:00 KST
    updatedAt: '2026-11-23T21:00:00.000Z',
  };
  const st: FeedSyncState = {
    uid,
    secret: 'c'.repeat(48),
    quizCount: 1,
    newMistakes: [
      { id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-23T20:30:00.000Z' },
      { id: 'm2', myPhrase: 'a2', naturalPhrase: 'b2', createdAt: '2026-11-23T20:30:00.000Z' },
    ],
    reviewMistakes: [],
    syncedAt: '2026-11-23T22:00:00.000Z', // 07:00 KST
  };

  try {
    assert.equal(FEED_DELIVERY_CUTOFF_MIN, 450);
    assert.equal(isAfterFeedDeliveryCutoffKst(kst0729), false);
    assert.equal(isAfterFeedDeliveryCutoffKst(kst0730), true);
    assert.equal(shouldAutoRegenerate(ready, st, kst0729), true);
    assert.equal(shouldAutoRegenerate(ready, st, kst0730), false);
    assert.equal(
      shouldAutoRegenerate({ ...ready, deliveredAt: '2026-11-23T22:10:00.000Z' }, st, kst0729),
      false
    );

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(ready));
    assert.equal(buildFeedDiag(st, { date, now: kst0729 }).autoRegenerateEligible, true);
    assert.equal(buildFeedDiag(st, { date, now: kst0730 }).autoRegenerateEligible, false);

    // Valid env override (08:00 KST = 480)
    process.env.FEED_DELIVERY_CUTOFF_MIN = '480';
    assert.equal(feedDeliveryCutoffMin(), 480);
    assert.equal(shouldAutoRegenerate(ready, st, kst0730), true);
    assert.equal(shouldAutoRegenerate(ready, st, kst0759), true);
    assert.equal(shouldAutoRegenerate(ready, st, kst0800), false);

    // Invalid env values fall back to default 450 (07:30 KST)
    for (const bad of ['-1', '1440', 'abc', '450.5', '']) {
      process.env.FEED_DELIVERY_CUTOFF_MIN = bad;
      assert.equal(feedDeliveryCutoffMin(), 450, `expected default 450 for ${JSON.stringify(bad)}`);
      assert.equal(isAfterFeedDeliveryCutoffKst(kst0729), false);
      assert.equal(isAfterFeedDeliveryCutoffKst(kst0730), true);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.FEED_DELIVERY_CUTOFF_MIN;
    else process.env.FEED_DELIVERY_CUTOFF_MIN = prevEnv;
    cleanup(uid);
  }
});

// ---------------------------------------------------------------------------------------------
// PR-08: force regeneration of a ready lecture works in a pending slot (LG-09 / DL-10 / X-04)
// ---------------------------------------------------------------------------------------------

const T_READY = Date.parse('2026-11-28T20:00:00.000Z'); // 05:00 KST on 11/29
const T_REGEN = T_READY + 10 * 60_000;
const REGEN_DATE = '2026-11-29';
const regenScript = (title: string) => ({ title, items: sampleScript, coachNote: '첫 문장. 둘째 문장.' });
const silent = () => ({ data: Buffer.alloc(24000 * 2), rate: 24000 });
const encodeAs =
  (ext: 'wav' | 'm4a', marker: string): LectureEncodeFn =>
  async (pcm, rate) => ({
    ext,
    mime: ext === 'wav' ? 'audio/wav' : 'audio/mp4',
    buffer: ext === 'wav' ? Buffer.concat([wavFromPcm(pcm, rate), Buffer.from(marker)]) : Buffer.from(marker),
  });
const feedStFor = (uid: string, over: Partial<FeedSyncState> = {}): FeedSyncState => ({
  uid,
  secret: 'r'.repeat(48),
  quizCount: 0,
  newMistakes: [],
  reviewMistakes: [],
  syncedAt: new Date(T_REGEN).toISOString(),
  ...over,
});

async function makeReadyLecture(uid: string, marker: string): Promise<void> {
  let done = false;
  startLectureJob(ai, uid, REGEN_DATE, mistakes, [], {
    now: T_READY,
    generateScriptFn: async () => regenScript('기존 강의'),
    synthesizeFn: async () => silent(),
    encodeFn: encodeAs('wav', marker),
    onReady: () => {
      done = true;
    },
  });
  for (let i = 0; i < 300 && !done; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(readLectureState(uid, REGEN_DATE, T_READY)?.status, 'ready');
}

function pendingFiles(uid: string): string[] {
  return fs.readdirSync(path.join(DATA_DIR, 'lectures', uid)).filter((n) => n.includes('.pending.'));
}

test('8) force regeneration keeps the ready lecture, audioUrl and regenerating:true until the swap, then replaces both atomically', async () => {
  const uid = uidFor('pending_ok');
  try {
    await makeReadyLecture(uid, 'OLD-AUDIO');
    const before = readLectureState(uid, REGEN_DATE, T_READY)!;
    const oldPath = lectureAudioPath(uid, REGEN_DATE)!;
    assert.ok(oldPath.endsWith('.wav'));

    const gate = onceLatch();
    const midTts = onceLatch();
    const ready = onceLatch();
    let onFailedCalls = 0;
    const out = startLectureJob(ai, uid, REGEN_DATE, mistakes, [], {
      force: true,
      now: T_REGEN,
      generateScriptFn: async () => regenScript('새 강의'),
      synthesizeFn: async () => {
        midTts.resolve();
        await gate.promise;
        return silent();
      },
      encodeFn: encodeAs('m4a', 'NEW-AUDIO'),
      onReady: () => ready.resolve(),
      onFailed: () => {
        onFailedCalls += 1;
      },
    });
    // the caller (app) still gets the new job's own state
    assert.equal(out.status, 'generating');
    assert.notEqual(out.createdAt, before.createdAt);
    await midTts.promise;

    // mid-regeneration: the ready lecture and its audio are untouched
    assert.equal(lectureRegenerating(uid, REGEN_DATE), true);
    const mid = readLectureState(uid, REGEN_DATE, T_REGEN)!;
    assert.equal(mid.status, 'ready');
    assert.equal(mid.title, '기존 강의');
    assert.equal(mid.createdAt, before.createdAt);
    assert.equal(lectureAudioPath(uid, REGEN_DATE), oldPath);
    assert.ok(fs.readFileSync(oldPath).includes('OLD-AUDIO'));

    // feed: audioUrl is kept, regenerating is set, status stays ready
    const feed = feedStFor(uid);
    const today = buildFeedToday(ai, feed, 'https://feed.test', { date: REGEN_DATE, now: T_REGEN, skipStart: true });
    assert.equal(today.status, 'ready');
    assert.equal(today.regenerating, true);
    assert.equal(today.audioUrl, `https://feed.test/feed/${feed.secret}/audio/${REGEN_DATE}.wav`);
    // app status: still "generating" so the app keeps polling, with the old audio available
    const payload = lectureStatusPayload(uid, REGEN_DATE)!;
    assert.equal(payload.status, 'generating');
    assert.equal(payload.regenerating, true);
    assert.equal(payload.hasAudio, true);
    // a second poll does not start another regeneration
    let started = 0;
    const regen = maybeAutoRegenerateToday(
      ai,
      feedStFor(uid, { newMistakes: [{ id: 'm9', myPhrase: 'a', naturalPhrase: 'b', createdAt: '2026-11-29T00:00:00Z' }] }),
      REGEN_DATE,
      { now: T_REGEN + 60_000, genRemote: null, segStore: null, startJob: (() => { started += 1; return out; }) as any }
    );
    assert.equal(regen, false);
    assert.equal(started, 0);

    gate.resolve();
    await ready.promise;

    // swapped: new lecture, new audio (other extension), old audio and pending files gone
    assert.equal(lectureRegenerating(uid, REGEN_DATE), false);
    const after = readLectureState(uid, REGEN_DATE, T_REGEN)!;
    assert.equal(after.status, 'ready');
    assert.equal(after.title, '새 강의');
    assert.notEqual(after.createdAt, before.createdAt);
    const newPath = lectureAudioPath(uid, REGEN_DATE)!;
    assert.ok(newPath.endsWith(`${REGEN_DATE}.m4a`));
    assert.equal(fs.readFileSync(newPath, 'utf8'), 'NEW-AUDIO');
    assert.equal(fs.existsSync(oldPath), false);
    assert.deepEqual(pendingFiles(uid), []);
    assert.equal(onFailedCalls, 0);
    const done = buildFeedToday(ai, feed, 'https://feed.test', { date: REGEN_DATE, now: T_REGEN, skipStart: true });
    assert.equal(done.regenerating, undefined);
    assert.equal(done.audioUrl, `https://feed.test/feed/${feed.secret}/audio/${REGEN_DATE}.m4a`);
  } finally {
    cleanup(uid);
  }
});

test('9) a failed force regeneration keeps the ready lecture and its audio, writes no failed state, skips the failure backup', async () => {
  const uid = uidFor('pending_fail');
  try {
    await makeReadyLecture(uid, 'OLD-AUDIO');
    const before = readLectureState(uid, REGEN_DATE, T_READY)!;
    const oldPath = lectureAudioPath(uid, REGEN_DATE)!;
    const failed = onceLatch();
    let onFailedCalls = 0;
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    try {
      startLectureJob(ai, uid, REGEN_DATE, mistakes, [], {
        force: true,
        now: T_REGEN,
        generateScriptFn: async () => {
          throw new Error('boom');
        },
        onFailed: () => {
          onFailedCalls += 1;
        },
      });
      assert.equal(lectureRegenerating(uid, REGEN_DATE), true);
      for (let i = 0; i < 300 && lectureRegenerating(uid, REGEN_DATE); i++) await new Promise((r) => setTimeout(r, 10));
      await flushTick();
      failed.resolve();
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
    await failed.promise;
    assert.equal(lectureRegenerating(uid, REGEN_DATE), false);
    const after = readLectureState(uid, REGEN_DATE, T_REGEN)!;
    assert.equal(after.status, 'ready');
    assert.equal(after.title, '기존 강의');
    assert.equal(after.createdAt, before.createdAt);
    assert.equal(after.error, undefined);
    assert.equal(lectureAudioPath(uid, REGEN_DATE), oldPath);
    assert.ok(fs.readFileSync(oldPath).includes('OLD-AUDIO'));
    assert.deepEqual(pendingFiles(uid), []);
    assert.equal(onFailedCalls, 0, 'the failed pending state must not be backed up over the ready lecture');
    const today = buildFeedToday(ai, feedStFor(uid), 'https://feed.test', { date: REGEN_DATE, now: T_REGEN, skipStart: true });
    assert.equal(today.status, 'ready');
    assert.ok(today.audioUrl);
    assert.equal(today.regenerating, undefined);
  } finally {
    cleanup(uid);
  }
});

test('10) orphaned pending files are swept at start, and a superseded regeneration writes nothing', async () => {
  const uid = uidFor('pending_orphans');
  const prevCap = process.env.LECTURE_DAILY_GEN_CAP;
  process.env.LECTURE_DAILY_GEN_CAP = '5'; // three script generations on one day
  try {
    await makeReadyLecture(uid, 'OLD-AUDIO');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    // leftovers of a crash: a staged audio, its tmp file, and another day's stage
    fs.writeFileSync(path.join(dir, `${REGEN_DATE}.pending.m4a`), 'x');
    fs.writeFileSync(path.join(dir, `${REGEN_DATE}.pending.m4a.123.tmp`), 'x');
    fs.writeFileSync(path.join(dir, '2026-11-20.pending.wav'), 'x');
    const gate = onceLatch();
    const midTts = onceLatch();
    startLectureJob(ai, uid, REGEN_DATE, mistakes, [], {
      force: true,
      now: T_REGEN,
      generateScriptFn: async () => regenScript('A'),
      synthesizeFn: async () => {
        midTts.resolve();
        await gate.promise;
        return silent();
      },
      encodeFn: encodeAs('m4a', 'A'),
    });
    assert.deepEqual(pendingFiles(uid), [], 'orphans are swept when a regeneration starts');
    await midTts.promise;
    // a second force supersedes the first: the first one's late finish writes nothing
    const second = onceLatch();
    startLectureJob(ai, uid, REGEN_DATE, mistakes, [], {
      force: true,
      now: T_REGEN + 1000,
      generateScriptFn: async () => regenScript('B'),
      synthesizeFn: async () => silent(),
      encodeFn: encodeAs('m4a', 'B'),
      onReady: () => second.resolve(),
    });
    await second.promise;
    gate.resolve();
    await flushTick();
    await flushTick();
    const after = readLectureState(uid, REGEN_DATE, T_REGEN)!;
    assert.equal(after.title, 'B');
    assert.equal(fs.readFileSync(lectureAudioPath(uid, REGEN_DATE)!, 'utf8'), 'B');
    assert.deepEqual(pendingFiles(uid), []);
  } finally {
    if (prevCap === undefined) delete process.env.LECTURE_DAILY_GEN_CAP;
    else process.env.LECTURE_DAILY_GEN_CAP = prevCap;
    cleanup(uid);
  }
});
