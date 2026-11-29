import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  lectureAudioPath,
  lectureRebuildInFlight,
  readLectureState,
  startLectureAudioRebuild,
  startLectureJob,
  type LectureMistakeInput,
  type LectureScriptItem,
  type LectureState,
} from '../server/lecture.ts';
import { wavFromPcm } from '../server/lectureAudioEncode.ts';
import {
  FEED_DELIVERY_CUTOFF_MIN,
  buildFeedDiag,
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
      { id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1' },
      { id: 'm2', myPhrase: 'a2', naturalPhrase: 'b2' },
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
