import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  installBackupLectureWithoutAudio,
  lectureRebuildInFlight,
  previousLectureInputNewIds,
  readLectureState,
  recordLectureBackupResult,
  startLectureAudioRebuild,
  type LectureMistakeInput,
  type LecturePcm,
  type LectureState,
} from '../server/lecture.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import {
  FEED_START_HOUR_KST,
  isBeforeFeedStartKst,
  buildFeedToday,
  buildFeedDiag,
  handleFeedDelivered,
  listRecentDelivered,
  FeedBackupUnavailableError,
  renderFeedHtml,
  shouldAutoRegenerate,
  maybeAutoRegenerateToday,
  type FeedSyncState,
} from '../server/feed.ts';

const ai = {} as GoogleGenAI;

function uidFor(name: string): string {
  return `test_sched_${name}_${process.pid}`;
}

function cleanup(uid: string) {
  fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
}

function feedState(uid: string, overrides: Partial<FeedSyncState> = {}): FeedSyncState {
  return {
    uid,
    secret: 's'.repeat(48),
    quizCount: 2,
    newMistakes: [{ id: 'm1', myPhrase: 'I go', naturalPhrase: 'I went', createdAt: '2026-11-24T00:00:00Z' }],
    reviewMistakes: [],
    syncedAt: '2026-11-24T01:00:00.000Z',
    ...overrides,
  };
}

function lectureState(uid: string, date: string, overrides: Partial<LectureState> = {}): LectureState {
  return {
    uid,
    date,
    status: 'ready',
    title: '제목',
    newMistakeIds: ['m1'],
    reviewMistakeIds: [],
    inputNewIds: ['m1'],
    inputReviewIds: [],
    ttsEngine: 'gemini',
    createdAt: '2026-11-24T00:30:00.000Z',
    updatedAt: '2026-11-24T00:30:00.000Z',
    ...overrides,
  };
}

test('1) isBeforeFeedStartKst checks 05:00 KST boundary', () => {
  assert.equal(FEED_START_HOUR_KST, 5);
  assert.equal(isBeforeFeedStartKst(Date.parse('2026-11-23T19:59:59.000Z')), true); // 04:59:59 KST
  assert.equal(isBeforeFeedStartKst(Date.parse('2026-11-23T20:00:00.000Z')), false); // 05:00:00 KST
  assert.equal(isBeforeFeedStartKst(Date.parse('2026-11-24T14:59:59.000Z')), false); // 23:59:59 KST
});

test('2-3) buildFeedToday gates generation before 05:00 KST (none & INTERRUPTED) and starts at 05:01 KST', () => {
  const uid = uidFor('gate_5am');
  const date = '2026-11-24';
  const before5 = Date.parse('2026-11-23T19:30:00.000Z'); // 04:30 KST
  const after5 = Date.parse('2026-11-23T20:01:00.000Z'); // 05:01 KST
  const st = feedState(uid);
  let startCalls = 0;
  try {
    const waiting = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: before5,
      startJob: () => {
        startCalls += 1;
        throw new Error('should not start');
      },
    });
    assert.equal(startCalls, 0);
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.startsAt, `${date}T05:00:00+09:00`);

    const dir = path.join(DATA_DIR, 'lectures', uid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(lectureState(uid, date, { status: 'failed', error: 'INTERRUPTED' })) // PR-11 (LG-12): only INTERRUPTED retries at once
    );
    const interruptedBefore5 = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: before5,
      startJob: () => {
        startCalls += 1;
        throw new Error('should not retry before 05:00');
      },
    });
    assert.equal(startCalls, 0);
    assert.equal(interruptedBefore5.status, 'waiting');
    assert.equal(interruptedBefore5.startsAt, `${date}T05:00:00+09:00`);
    assert.equal(interruptedBefore5.error, undefined);

    const started = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      startJob: (_ai, u, d) => {
        startCalls += 1;
        return lectureState(u, d, { status: 'generating' });
      },
    });
    assert.equal(startCalls, 1);
    assert.equal(started.status, 'generating');
  } finally {
    cleanup(uid);
  }
});

test('4-5) shouldAutoRegenerate decision table rows 1-7 and loop guard', () => {
  const before5 = Date.parse('2026-11-23T19:30:00.000Z');
  const after5 = Date.parse('2026-11-23T22:00:00.000Z'); // 07:00 KST (within 05:00-07:30)
  const uid = 'u_decision';
  const date = '2026-11-24';

  const stNovel = feedState(uid, {
    syncedAt: '2026-11-24T01:00:00.000Z',
    newMistakes: [
      { id: 'm1', myPhrase: 'a', naturalPhrase: 'b', createdAt: '2026-11-24T00:10:00.000Z' },
      { id: 'm2', myPhrase: 'c', naturalPhrase: 'd', createdAt: '2026-11-24T00:10:00.000Z' },
    ],
  });
  const ready = lectureState(uid, date, { createdAt: '2026-11-24T00:30:00.000Z' });

  // Row 1: before 05:00 KST -> false
  assert.equal(shouldAutoRegenerate(ready, stNovel, before5), false);
  // Row 2: autoRegenerate: false -> false
  assert.equal(shouldAutoRegenerate(ready, { ...stNovel, autoRegenerate: false }, after5), false);
  // Row 3: null or failed -> false; generating -> allowed
  assert.equal(shouldAutoRegenerate(null, stNovel, after5), false);
  assert.equal(shouldAutoRegenerate({ ...ready, status: 'failed' }, stNovel, after5), false);
  assert.equal(shouldAutoRegenerate({ ...ready, status: 'generating' }, stNovel, after5), true);
  // Row 4: sync not newer -> false
  assert.equal(
    shouldAutoRegenerate({ ...ready, createdAt: '2026-11-24T01:00:00.000Z' }, stNovel, after5),
    false
  );
  // Row 5-6: legacy fallback (no inputNewIds) -> false when m1, m2 already in newMistakeIds
  assert.equal(
    shouldAutoRegenerate(
      { ...ready, inputNewIds: undefined, newMistakeIds: ['m1', 'm2'] },
      stNovel,
      after5
    ),
    false
  );
  // Row 5-6: N1-dropped item (in inputNewIds, absent from script/newMistakeIds) -> false
  assert.equal(
    shouldAutoRegenerate(
      { ...ready, inputNewIds: ['m1', 'm2'], newMistakeIds: ['m1'] },
      stNovel,
      after5
    ),
    false
  );
  // Row 7: newer sync with unseen new id -> true
  assert.equal(shouldAutoRegenerate(ready, stNovel, after5), true);
  // Loop guard: after regen, createdAt > syncedAt -> false on next call
  const regenerated = lectureState(uid, date, {
    createdAt: '2026-11-24T01:00:05.000Z',
    inputNewIds: ['m1', 'm2'],
  });
  assert.equal(shouldAutoRegenerate(regenerated, stNovel, after5), false);
});

test('6) maybeAutoRegenerateToday calls startJob with force:true exactly once over two GETs', () => {
  const uid = uidFor('two_gets');
  const date = '2026-11-24';
  const after5 = Date.parse('2026-11-23T22:00:00.000Z'); // 07:00 KST (within 05:00-07:30)
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const calls: Array<{ force?: boolean }> = [];

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(lectureState(uid, date, { createdAt: '2026-11-24T00:30:00.000Z' }))
    );
    const st = feedState(uid, {
      syncedAt: '2026-11-24T01:00:00.000Z',
      newMistakes: [
        { id: 'm1', myPhrase: 'a', naturalPhrase: 'b', createdAt: '2026-11-24T00:10:00.000Z' },
        { id: 'm2', myPhrase: 'c', naturalPhrase: 'd', createdAt: '2026-11-24T00:10:00.000Z' },
      ],
    });
    const stubStart = (_ai: GoogleGenAI, u: string, d: string, _n: any, _r: any, opts: any) => {
      calls.push({ force: opts?.force });
      const next = lectureState(u, d, {
        status: 'ready',
        createdAt: '2026-11-24T01:00:05.000Z',
        inputNewIds: ['m1', 'm2'],
      });
      fs.writeFileSync(path.join(dir, `${d}.json`), JSON.stringify(next));
      return next;
    };

    const g1 = buildFeedToday(ai, st, 'https://example.test', { date, now: after5, startJob: stubStart as any });
    const g2 = buildFeedToday(ai, st, 'https://example.test', { date, now: after5, startJob: stubStart as any });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].force, true);
    assert.equal(g1.status, 'ready');
    assert.equal(g2.status, 'ready');
  } finally {
    cleanup(uid);
  }
});

test('7) buildFeedToday returns status:failed + diagnostic fields for failed lectures and matches buildFeedDiag', async () => {
  const uid = uidFor('failed_contract');
  const date = '2026-11-29';
  const before5 = Date.parse('2026-11-28T19:30:00.000Z'); // 04:30 KST
  const after5 = Date.parse('2026-11-28T21:15:00.000Z'); // 06:15 KST
  const dir = path.join(DATA_DIR, 'lectures', uid);
  // PR-14: a start needs a mistake made after the cut-off (no previous lecture here: yesterday 00:00 KST).
  const st = feedState(uid, {
    newMistakes: [{ id: 'm1', myPhrase: 'I go', naturalPhrase: 'I went', createdAt: '2026-11-28T10:00:00.000Z' }],
  });
  const prevCap = process.env.LECTURE_DAILY_GEN_CAP;
  delete process.env.LECTURE_DAILY_GEN_CAP;

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${date}.gen.json`),
      JSON.stringify({
        genCount: 1,
        cooldownUntil: '2026-11-28T21:37:00.000Z',
        cooldownCode: 'STEP_TIMEOUT',
        lastSkip: {
          reason: 'cooldown',
          at: '2026-11-28T21:10:00.000Z',
          until: '2026-11-28T21:37:00.000Z',
        },
      })
    );

    const checkDiagMatch = (today: ReturnType<typeof buildFeedToday>, now: number) => {
      const diag = buildFeedDiag(st, { date, now });
      assert.equal(today.audioRetryAfter, diag.audioRetryAfter);
      assert.equal(today.genBlockedUntil, diag.genBlockedUntil);
      assert.equal(today.genSkipReason, diag.genSkipReason);
      assert.equal(today.dailyGenCount, diag.dailyGenCount);
      assert.equal(today.dailyGenCap, diag.dailyGenCap);
    };

    // GENERATION_FAILED, GEN_SKIPPED, TIMED_OUT, INTERRUPTED, and empty error -> status:'failed'
    for (const errCode of ['GENERATION_FAILED', 'GEN_SKIPPED', 'TIMED_OUT', 'INTERRUPTED', undefined]) {
      fs.writeFileSync(
        path.join(dir, `${date}.json`),
        JSON.stringify(
          lectureState(uid, date, {
            status: 'failed',
            error: errCode,
            audioRetryAfter: '2026-11-28T21:37:00.000Z',
          })
        )
      );
      const today = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        skipStart: true,
      });
      assert.equal(today.status, 'failed');
      assert.equal(today.error, errCode || 'GENERATION_FAILED');
      assert.equal(today.audioRetryAfter, '2026-11-28T21:37:00.000Z');
      assert.equal(today.genBlockedUntil, '2026-11-28T21:37:00.000Z');
      assert.equal(today.genSkipReason, 'cooldown');
      assert.equal(today.dailyGenCount, 1);
      assert.equal(today.dailyGenCap, 2);
      checkDiagMatch(today, after5);
    }

    // Before 05:00 KST, failed still returns waiting with unchanged key set
    const waiting = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: before5,
      skipStart: true,
    });
    assert.deepEqual(Object.keys(waiting), [
      'date',
      'status',
      'title',
      'itemCount',
      'coachNote',
      'audioUrl',
      'audioRestoring',
      'quizCount',
      'startsAt',
    ]);
    assert.equal(waiting.status, 'waiting');

    // NOTHING_TO_TEACH -> status:'nothing' without error or control fields
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(lectureState(uid, date, { status: 'failed', error: 'NOTHING_TO_TEACH' }))
    );
    const nothing = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      skipStart: true,
    });
    assert.deepEqual(Object.keys(nothing), [
      'date',
      'status',
      'title',
      'itemCount',
      'coachNote',
      'audioUrl',
      'audioRestoring',
      'quizCount',
    ]);
    assert.equal(nothing.status, 'nothing');

    // generating and ready+audioUrl preserve exact legacy key set (no new fields)
    fs.rmSync(path.join(dir, `${date}.json`), { force: true });
    const generating = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      startJob: () => lectureState(uid, date, { status: 'generating' }),
    });
    assert.deepEqual(Object.keys(generating), [
      'date',
      'status',
      'title',
      'itemCount',
      'coachNote',
      'audioUrl',
      'audioRestoring',
      'quizCount',
    ]);
    assert.equal(generating.status, 'generating');

    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(lectureState(uid, date, { status: 'ready', audioFile: `${date}.mp3`, itemCount: 2 }))
    );
    fs.writeFileSync(path.join(dir, `${date}.mp3`), Buffer.from('ID3'));
    const readyWithAudio = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      skipStart: true,
    });
    assert.deepEqual(Object.keys(readyWithAudio), [
      'date',
      'status',
      'title',
      'itemCount',
      'coachNote',
      'audioUrl',
      'audioRestoring',
      'quizCount',
      'createdAt', // PR-10: the version the box reports back with POST /delivered
    ]);
    assert.equal(readyWithAudio.status, 'ready');
    assert.ok(readyWithAudio.audioUrl);

    // ready + audioUrl: null (both audioRestoring: true and audio missing) include 5 diag fields
    fs.rmSync(path.join(dir, `${date}.mp3`), { force: true });
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(
        lectureState(uid, date, {
          status: 'ready',
          audioStatus: 'missing',
          audioRetryAfter: '2026-11-28T21:37:00.000Z',
          script: [
            {
              mistakeId: 'm1',
              kind: 'new',
              myPhrase: 'I go',
              naturalPhrase: 'I went',
              explanation: '시제',
              dialogue: [{ speaker: 'Coach', line: 'I went.' }],
              meaningKo: '갔다',
              answerEnglish: 'I went',
            },
          ],
        })
      )
    );
    const pending: Array<(p: LecturePcm) => void> = [];
    let released = false;
    const silentPcm = (): LecturePcm => ({ data: Buffer.alloc(4800), rate: 24000 });
    const wavEncode: LectureEncodeFn = async (pcm, rate) => ({
      buffer: wavFromPcm(pcm, rate),
      ext: 'wav',
      mime: 'audio/wav',
    });
    startLectureAudioRebuild(ai, uid, date, undefined, {
      now: after5,
      ignoreCooldown: true,
      synthesizeFn: () =>
        released ? Promise.resolve(silentPcm()) : new Promise<LecturePcm>((r) => { pending.push(r); }),
      encodeFn: wavEncode,
    });
    const restoring = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      skipStart: true,
    });
    assert.equal(restoring.status, 'ready');
    assert.equal(restoring.audioUrl, null);
    assert.equal(restoring.audioRestoring, true);
    checkDiagMatch(restoring, after5);
    released = true;
    for (const r of pending.splice(0)) r(silentPcm());
    await lectureRebuildInFlight(uid, date);

    fs.rmSync(path.join(dir, `${date}.wav`), { force: true });
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(
        lectureState(uid, date, {
          status: 'ready',
          audioStatus: 'missing',
          error: 'GENERATION_FAILED',
          audioRetryAfter: '2026-11-28T21:37:00.000Z',
        })
      )
    );
    const missing = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: after5,
      skipStart: true,
    });
    assert.equal(missing.status, 'ready');
    assert.equal(missing.audioUrl, null);
    assert.equal(missing.audioRestoring, false);
    assert.equal(missing.error, 'GENERATION_FAILED');
    checkDiagMatch(missing, after5);
  } finally {
    if (prevCap === undefined) delete process.env.LECTURE_DAILY_GEN_CAP;
    else process.env.LECTURE_DAILY_GEN_CAP = prevCap;
    cleanup(uid);
  }
});

test('8) renderFeedHtml renders failed status label', () => {
  const html = renderFeedHtml({
    date: '2026-11-29',
    status: 'failed',
    title: null,
    itemCount: 0,
    coachNote: null,
    audioUrl: null,
    audioRestoring: false,
    quizCount: 10,
    error: 'GENERATION_FAILED',
  });
  assert.ok(html.includes('생성 실패 — 자동 재시도 대기 중'));
  assert.ok(html.includes('(failed)'));
});

test('9) buildFeedToday matches shared contract fixtures under tests/fixtures/feedToday', () => {
  const uid = uidFor('fixtures');
  const date = '2026-11-29';
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const fixtureDir = path.resolve(DATA_DIR, '..', 'tests', 'fixtures', 'feedToday');
  const st = feedState(uid, { quizCount: 10 });
  const prevCap = process.env.LECTURE_DAILY_GEN_CAP;
  delete process.env.LECTURE_DAILY_GEN_CAP;

  const loadFixture = (name: string) => {
    const raw = fs.readFileSync(path.join(fixtureDir, name), 'utf-8');
    assert.equal(raw.includes(st.secret), false, `${name} must not contain secret`);
    assert.equal(raw.includes('example.test'), false, `${name} must not contain test URL`);
    assert.equal(raw.includes('aicall.ai.studio'), false, `${name} must not contain live URL`);
    return JSON.parse(raw);
  };

  try {
    fs.mkdirSync(dir, { recursive: true });

    // 1. failed GENERATION_FAILED
    const now1 = Date.parse('2026-11-28T21:15:00.000Z');
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(
        lectureState(uid, date, {
          status: 'failed',
          error: 'GENERATION_FAILED',
          audioRetryAfter: '2026-11-28T21:37:00.000Z',
        })
      )
    );
    fs.writeFileSync(
      path.join(dir, `${date}.gen.json`),
      JSON.stringify({
        genCount: 1,
        cooldownUntil: '2026-11-28T21:37:00.000Z',
        cooldownCode: 'STEP_TIMEOUT',
        lastSkip: { reason: 'cooldown', at: '2026-11-28T21:10:00.000Z', until: '2026-11-28T21:37:00.000Z' },
      })
    );
    assert.deepEqual(
      buildFeedToday(ai, st, 'https://example.test', { date, now: now1, skipStart: true }),
      loadFixture('failed_generation_failed.json')
    );

    // 2. failed GEN_SKIPPED (daily_cap)
    const now2 = Date.parse('2026-11-28T21:20:00.000Z');
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(
        lectureState(uid, date, {
          status: 'failed',
          error: 'GEN_SKIPPED',
          audioRetryAfter: '2026-11-29T15:00:00.000Z',
        })
      )
    );
    fs.writeFileSync(
      path.join(dir, `${date}.gen.json`),
      JSON.stringify({
        genCount: 2,
        lastSkip: { reason: 'daily_cap', at: '2026-11-28T21:18:00.000Z', until: '2026-11-29T15:00:00.000Z' },
      })
    );
    assert.deepEqual(
      buildFeedToday(ai, st, 'https://example.test', { date, now: now2, skipStart: true }),
      loadFixture('failed_gen_skipped_daily_cap.json')
    );

    // 3. ready + audioUrl null (missing)
    const now3 = Date.parse('2026-11-28T22:00:00.000Z');
    fs.writeFileSync(
      path.join(dir, `${date}.json`),
      JSON.stringify(
        lectureState(uid, date, {
          status: 'ready',
          audioStatus: 'missing',
          title: '오늘의 복습 강의',
          coachNote: '오늘도 잘했어요. 내일도 이어가요.',
          itemCount: 2,
          error: 'GENERATION_FAILED',
          audioRetryAfter: '2026-11-28T22:30:00.000Z',
        })
      )
    );
    fs.writeFileSync(
      path.join(dir, `${date}.gen.json`),
      JSON.stringify({
        genCount: 1,
        rebuildCount: 1,
        cooldownUntil: '2026-11-28T22:30:00.000Z',
        cooldownCode: 'UNAVAILABLE',
        lastSkip: { reason: 'cooldown', at: '2026-11-28T21:55:00.000Z', until: '2026-11-28T22:30:00.000Z' },
      })
    );
    assert.deepEqual(
      buildFeedToday(ai, st, 'https://example.test', { date, now: now3, skipStart: true }),
      loadFixture('ready_audio_missing.json')
    );
  } finally {
    if (prevCap === undefined) delete process.env.LECTURE_DAILY_GEN_CAP;
    else process.env.LECTURE_DAILY_GEN_CAP = prevCap;
    cleanup(uid);
  }
});

test('10) buildFeedToday excludes previous ready inputNewIds on new start, handles partial overlap, failed prev, missing dir, review-only (no start since PR-14), and autoRegenerate:false', () => {
  const after5 = Date.parse('2026-11-24T20:01:00.000Z'); // 2026-11-25 05:01 KST
  const date = '2026-11-25';
  const prevDate = '2026-11-24';

  // (1) Same inputNewIds as yesterday's ready lecture & no review -> no startJob, status: nothing
  {
    const uid = uidFor('prev_all_dup');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let starts = 0;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${prevDate}.json`),
        JSON.stringify(lectureState(uid, prevDate, { status: 'ready', inputNewIds: ['m1', 'm2'] }))
      );
      const st = feedState(uid, {
        newMistakes: [
          { id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' },
          { id: 'm2', myPhrase: 'a2', naturalPhrase: 'b2', createdAt: '2026-11-24T10:00:00.000Z' },
        ],
        reviewMistakes: [],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: () => {
          starts += 1;
          throw new Error('should not start when all newMistakes were already taught');
        },
      });
      assert.equal(starts, 0);
      assert.equal(out.status, 'nothing');
    } finally {
      cleanup(uid);
    }
  }

  // (2) Partial overlap -> startJob receives only non-overlapping newMistakes
  {
    const uid = uidFor('prev_partial');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let receivedNew: LectureMistakeInput[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${prevDate}.json`),
        JSON.stringify(lectureState(uid, prevDate, { status: 'ready', inputNewIds: ['m1'], newMistakeIds: ['m1'] }))
      );
      const st = feedState(uid, {
        newMistakes: [
          { id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' },
          { id: 'm2', myPhrase: 'a2', naturalPhrase: 'b2', createdAt: '2026-11-24T10:00:00.000Z' },
        ],
        reviewMistakes: [],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: (_ai, u, d, newList) => {
          receivedNew = newList;
          return lectureState(u, d, { status: 'generating' });
        },
      });
      assert.equal(out.status, 'generating');
      assert.deepEqual(
        receivedNew.map((m) => m.id),
        ['m2']
      );
    } finally {
      cleanup(uid);
    }
  }

  // (3) Yesterday's lecture was failed -> do not exclude its inputNewIds
  {
    const uid = uidFor('prev_failed');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let receivedNew: LectureMistakeInput[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${prevDate}.json`),
        JSON.stringify(lectureState(uid, prevDate, { status: 'failed', error: 'GENERATION_FAILED', inputNewIds: ['m1'] }))
      );
      const st = feedState(uid, {
        newMistakes: [{ id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' }],
        reviewMistakes: [],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: (_ai, u, d, newList) => {
          receivedNew = newList;
          return lectureState(u, d, { status: 'generating' });
        },
      });
      assert.equal(out.status, 'generating');
      assert.deepEqual(
        receivedNew.map((m) => m.id),
        ['m1']
      );
    } finally {
      cleanup(uid);
    }
  }

  // (4) No previous files (fresh server, dir does not exist) -> no exclusion and no mkdir
  {
    const uid = uidFor('prev_none');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let receivedNew: LectureMistakeInput[] = [];
    try {
      cleanup(uid);
      const st = feedState(uid, {
        newMistakes: [{ id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' }],
        reviewMistakes: [],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: (_ai, u, d, newList) => {
          receivedNew = newList;
          return lectureState(u, d, { status: 'generating' });
        },
      });
      assert.equal(out.status, 'generating');
      assert.deepEqual(
        receivedNew.map((m) => m.id),
        ['m1']
      );
    } finally {
      cleanup(uid);
    }
  }

  // (5) All newMistakes excluded, reviewMistakes remain -> NO start (PR-14: review items alone never start a lecture)
  {
    const uid = uidFor('prev_review_only');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let starts = 0;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${prevDate}.json`),
        JSON.stringify(lectureState(uid, prevDate, { status: 'ready', inputNewIds: ['m1'] }))
      );
      const st = feedState(uid, {
        newMistakes: [{ id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' }],
        reviewMistakes: [{ id: 'r1', myPhrase: 'ra', naturalPhrase: 'rb' }],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: () => {
          starts += 1;
          throw new Error('should not start from review mistakes alone');
        },
      });
      assert.equal(starts, 0);
      assert.equal(out.status, 'nothing');
    } finally {
      cleanup(uid);
    }
  }

  // (6) Evening review stored autoRegenerate:false -> next morning first start is NOT blocked
  {
    const uid = uidFor('prev_autoregen_false');
    const dir = path.join(DATA_DIR, 'lectures', uid);
    let starts = 0;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${prevDate}.json`),
        JSON.stringify(lectureState(uid, prevDate, { status: 'ready', inputNewIds: ['m1'] }))
      );
      const st = feedState(uid, {
        autoRegenerate: false,
        syncedAt: '2026-11-24T12:00:00.000Z', // 21:00 KST previous evening
        newMistakes: [
          { id: 'm1', myPhrase: 'a1', naturalPhrase: 'b1', createdAt: '2026-11-24T10:00:00.000Z' },
          { id: 'm2', myPhrase: 'a2', naturalPhrase: 'b2', createdAt: '2026-11-24T10:00:00.000Z' },
        ],
        reviewMistakes: [],
      });
      const out = buildFeedToday(ai, st, 'https://example.test', {
        date,
        now: after5,
        startJob: (_ai, u, d, newList) => {
          starts += 1;
          assert.deepEqual(
            newList.map((m) => m.id),
            ['m2']
          );
          return lectureState(u, d, { status: 'generating' });
        },
      });
      assert.equal(starts, 1);
      assert.equal(out.status, 'generating');
    } finally {
      cleanup(uid);
    }
  }
});

test('11) previousLectureInputNewIds ignores .tmp, malformed JSON, other uid, and >7d files, and unions inputNewIds+newMistakeIds', () => {
  const uid = uidFor('prev_helper');
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const date = '2026-11-29';

  try {
    // Missing dir -> empty Set, does not create directory
    cleanup(uid);
    assert.deepEqual([...previousLectureInputNewIds(uid, date)], []);
    assert.equal(fs.existsSync(dir), false);

    fs.mkdirSync(dir, { recursive: true });
    // Ignored: .tmp file, broken JSON, other uid, today/future date, 8 days old
    fs.writeFileSync(
      path.join(dir, '2026-11-28.json.tmp'),
      JSON.stringify(lectureState(uid, '2026-11-28', { inputNewIds: ['tmp-id'] }))
    );
    fs.writeFileSync(path.join(dir, '2026-11-28.json'), '{not-valid-json');
    fs.writeFileSync(
      path.join(dir, '2026-11-27.json'),
      JSON.stringify(lectureState('other-uid', '2026-11-27', { inputNewIds: ['other-id'] }))
    );
    fs.writeFileSync(
      path.join(dir, '2026-11-29.json'),
      JSON.stringify(lectureState(uid, '2026-11-29', { inputNewIds: ['today-id'] }))
    );
    fs.writeFileSync(
      path.join(dir, '2026-11-21.json'),
      JSON.stringify(lectureState(uid, '2026-11-21', { inputNewIds: ['too-old-8d'] }))
    );

    // Only 8-day-old + ignored files -> empty
    assert.deepEqual([...previousLectureInputNewIds(uid, date)], []);

    // Add valid ready lecture 7 days ago (included) -> union of inputNewIds & newMistakeIds
    fs.writeFileSync(
      path.join(dir, '2026-11-22.json'),
      JSON.stringify(
        lectureState(uid, '2026-11-22', {
          status: 'ready',
          inputNewIds: ['d7-in'],
          newMistakeIds: ['d7-out'],
        })
      )
    );
    assert.deepEqual([...previousLectureInputNewIds(uid, date)].sort(), ['d7-in', 'd7-out']);

    // Add more recent ready lecture (2026-11-26) -> picks only most recent ready one
    fs.writeFileSync(
      path.join(dir, '2026-11-26.json'),
      JSON.stringify(
        lectureState(uid, '2026-11-26', {
          status: 'ready',
          inputNewIds: ['r1', 'r2'],
          newMistakeIds: ['r2', 'r3'],
        })
      )
    );
    assert.deepEqual([...previousLectureInputNewIds(uid, date)].sort(), ['r1', 'r2', 'r3']);
  } finally {
    cleanup(uid);
  }
});

test('12) shouldAutoRegenerate and maybeAutoRegenerateToday exclude previous ready inputNewIds during 05:00-07:30 KST', () => {
  const uid = uidFor('autoregen_prev_exclude');
  const prevDate = '2026-11-24';
  const date = '2026-11-25';
  const at0600Kst = Date.parse('2026-11-24T21:00:00.000Z'); // 06:00 KST (within 05:00-07:30)
  const dir = path.join(DATA_DIR, 'lectures', uid);

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${prevDate}.json`),
      JSON.stringify(lectureState(uid, prevDate, { status: 'ready', inputNewIds: ['p1'], newMistakeIds: ['p1'] }))
    );
    const todayLecture = lectureState(uid, date, {
      status: 'ready',
      createdAt: '2026-11-24T20:10:00.000Z', // 05:10 KST
      inputNewIds: ['n1'],
      newMistakeIds: ['n1'],
    });
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(todayLecture));

    const p1 = { id: 'p1', myPhrase: 'prev a', naturalPhrase: 'prev b' };
    const n1 = { id: 'n1', myPhrase: 'today a', naturalPhrase: 'today b', createdAt: '2026-11-24T20:00:00.000Z' };
    const n2 = { id: 'n2', myPhrase: 'fresh a', naturalPhrase: 'fresh b', createdAt: '2026-11-24T20:00:00.000Z' };

    // Sync newer than today's lecture, but only has yesterday's p1 and today's n1 -> no regen
    const stOnlyPrevAndCurrent = feedState(uid, {
      syncedAt: '2026-11-24T20:50:00.000Z', // 05:50 KST
      newMistakes: [p1, n1],
      reviewMistakes: [],
    });
    assert.equal(shouldAutoRegenerate(todayLecture, stOnlyPrevAndCurrent, at0600Kst), false);

    let startCalls = 0;
    let receivedNew: LectureMistakeInput[] = [];
    const stubStart = (_ai: GoogleGenAI, u: string, d: string, newList: LectureMistakeInput[]) => {
      startCalls += 1;
      receivedNew = newList;
      return lectureState(u, d, { status: 'generating' });
    };

    const ran1 = maybeAutoRegenerateToday(ai, stOnlyPrevAndCurrent, date, {
      now: at0600Kst,
      startJob: stubStart as any,
    });
    assert.equal(ran1, false);
    assert.equal(startCalls, 0);

    // Sync includes genuinely new n2 -> starts once and excludes p1
    const stWithNovel = feedState(uid, {
      syncedAt: '2026-11-24T20:55:00.000Z', // 05:55 KST
      newMistakes: [p1, n1, n2],
      reviewMistakes: [],
    });
    assert.equal(shouldAutoRegenerate(todayLecture, stWithNovel, at0600Kst), true);

    const ran2 = maybeAutoRegenerateToday(ai, stWithNovel, date, {
      now: at0600Kst,
      startJob: stubStart as any,
    });
    assert.equal(ran2, true);
    assert.equal(startCalls, 1);
    assert.equal(
      receivedNew.some((m) => m.id === 'p1'),
      false
    );
    assert.deepEqual(
      receivedNew.map((m) => m.id),
      ['n1', 'n2']
    );
  } finally {
    cleanup(uid);
  }
});

// ---- PR-10: POST /feed/:secret/delivered ----

const DELIVERED_TODAY = '2026-11-29';
const DELIVERED_CREATED = '2026-11-28T20:10:00.000Z';

function fakeRes() {
  const out: { status: number; body: unknown; headers: Record<string, string> } = { status: 200, body: undefined, headers: {} };
  const res = {
    set(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
    send(body: unknown) {
      out.body = body;
      return res;
    },
  };
  return { res, out };
}

function writeLecture(uid: string, date: string, state: LectureState) {
  const dir = path.join(DATA_DIR, 'lectures', uid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(state));
}

async function postDelivered(uid: string, body: unknown, now = Date.parse('2026-11-28T21:40:00.000Z')) {
  const { res, out } = fakeRes();
  await handleFeedDelivered('s'.repeat(48), body, res, {
    loadFeed: async () => feedState(uid),
    today: DELIVERED_TODAY,
    now,
  });
  return out;
}

test('13) POST delivered records deliveredAt/tgMessageId, repeats are idempotent 200, and PR-02 then stops auto-regeneration', async () => {
  const uid = uidFor('delivered_ok');
  try {
    writeLecture(
      uid,
      DELIVERED_TODAY,
      lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED, reviewMistakeIds: ['r1', 'r2'], newMistakeIds: ['m1'] })
    );
    const first = await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 4321 });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, {
      ok: true,
      date: DELIVERED_TODAY,
      deliveredAt: '2026-11-28T21:40:00.000Z',
      alreadyRecorded: false,
    });
    const stored = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'lectures', uid, `${DELIVERED_TODAY}.json`), 'utf-8'));
    assert.equal(stored.deliveredAt, '2026-11-28T21:40:00.000Z');
    assert.equal(stored.tgMessageId, '4321');
    assert.equal(stored.status, 'ready');
    assert.deepEqual(stored.reviewMistakeIds, ['r1', 'r2']);

    // same report again (the box retried): 200, nothing changes
    const again = await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: '4321' }, Date.parse('2026-11-28T22:00:00.000Z'));
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, {
      ok: true,
      date: DELIVERED_TODAY,
      deliveredAt: '2026-11-28T21:40:00.000Z',
      alreadyRecorded: true,
    });
    // a second Telegram message for the same version is reported, the first record is kept
    const dup = await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 9999 });
    assert.equal(dup.status, 200);
    assert.equal((dup.body as any).duplicateMessage, true);
    assert.equal(readLectureState(uid, DELIVERED_TODAY)?.tgMessageId, '4321');

    // deliveredAt is what PR-02 reads: a sync with a novel mistake no longer regenerates before 07:30 KST
    const lecture = readLectureState(uid, DELIVERED_TODAY)!;
    const st = feedState(uid, {
      syncedAt: '2026-11-28T21:50:00.000Z',
      newMistakes: [{ id: 'novel', myPhrase: 'a', naturalPhrase: 'b', createdAt: '2026-11-28T12:00:00.000Z' }],
    });
    assert.equal(shouldAutoRegenerate(lecture, st, Date.parse('2026-11-28T21:55:00.000Z')), false);
    assert.equal(shouldAutoRegenerate({ ...lecture, deliveredAt: undefined }, st, Date.parse('2026-11-28T21:55:00.000Z')), true);
  } finally {
    cleanup(uid);
  }
});

test('14) POST delivered rejects invalid input with 400 and records nothing', async () => {
  const uid = uidFor('delivered_400');
  try {
    writeLecture(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED }));
    const good = { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 77 };
    const cases: Array<[unknown, string]> = [
      [undefined, 'BAD_REQUEST'],
      [null, 'BAD_REQUEST'],
      ['x', 'BAD_REQUEST'],
      [[good], 'BAD_REQUEST'],
      [{ ...good, date: undefined }, 'INVALID_DATE'],
      [{ ...good, date: 20261129 }, 'INVALID_DATE'],
      [{ ...good, date: '2026-1-9' }, 'INVALID_DATE'],
      [{ ...good, date: '2026-02-30' }, 'INVALID_DATE'],
      [{ ...good, date: '../../etc' }, 'INVALID_DATE'],
      [{ ...good, date: '2026-11-30' }, 'INVALID_DATE'], // after today
      [{ ...good, date: '2026-11-21' }, 'INVALID_DATE'], // older than 7 days
      [{ ...good, createdAt: undefined }, 'INVALID_CREATED_AT'],
      [{ ...good, createdAt: 'yesterday' }, 'INVALID_CREATED_AT'],
      [{ ...good, createdAt: `${DELIVERED_CREATED}${'x'.repeat(40)}` }, 'INVALID_CREATED_AT'],
      [{ ...good, tgMessageId: undefined }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: 0 }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: -5 }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: 1.5 }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: '12ab' }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: '1'.repeat(21) }, 'INVALID_TG_MESSAGE_ID'],
      [{ ...good, tgMessageId: { n: 1 } }, 'INVALID_TG_MESSAGE_ID'],
    ];
    for (const [body, error] of cases) {
      const r = await postDelivered(uid, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.deepEqual(r.body, { ok: false, error }, JSON.stringify(body));
    }
    assert.equal(readLectureState(uid, DELIVERED_TODAY)?.deliveredAt, undefined);
    // the same body is fine once it is valid (a 7-day-old date is still inside the range)
    assert.equal((await postDelivered(uid, good)).status, 200);
  } finally {
    cleanup(uid);
  }
});

test('15) POST delivered: other createdAt -> 409 and not recorded; not ready -> 409; no lecture -> 404; no feed -> 404; backup down -> 503', async () => {
  const uid = uidFor('delivered_409');
  try {
    writeLecture(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED }));
    const other = await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: '2026-11-28T19:00:00.000Z', tgMessageId: 5 });
    assert.equal(other.status, 409);
    assert.deepEqual(other.body, { ok: false, error: 'CREATED_AT_MISMATCH' });
    assert.equal(readLectureState(uid, DELIVERED_TODAY)?.deliveredAt, undefined);

    // the same version stays refused once it is delivered and then regenerated under a new createdAt
    assert.equal((await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 5 })).status, 200);
    const regenerated = await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: '2026-11-28T22:30:00.000Z', tgMessageId: 6 });
    assert.equal(regenerated.status, 409);

    writeLecture(uid, '2026-11-28', lectureState(uid, '2026-11-28', { status: 'failed', createdAt: DELIVERED_CREATED, error: 'GENERATION_FAILED' }));
    const failed = await postDelivered(uid, { date: '2026-11-28', createdAt: DELIVERED_CREATED, tgMessageId: 5 });
    assert.equal(failed.status, 409);
    assert.deepEqual(failed.body, { ok: false, error: 'LECTURE_NOT_READY' });

    const none = await postDelivered(uid, { date: '2026-11-27', createdAt: DELIVERED_CREATED, tgMessageId: 5 });
    assert.equal(none.status, 404);
    assert.deepEqual(none.body, { ok: false, error: 'LECTURE_NOT_FOUND' });

    // no feed for this secret: same 404 as the GET routes, nothing else is read or written
    const { res, out } = fakeRes();
    await handleFeedDelivered('x'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 5 }, res, {
      loadFeed: async () => null,
      today: DELIVERED_TODAY,
    });
    assert.equal(out.status, 404);
    assert.equal(out.body, 'Not found');

    const down = fakeRes();
    await handleFeedDelivered('x'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 5 }, down.res, {
      loadFeed: async () => {
        throw new FeedBackupUnavailableError();
      },
      today: DELIVERED_TODAY,
    });
    assert.equal(down.out.status, 503);
    assert.equal(down.out.headers['retry-after'], '30');
    assert.deepEqual(down.out.body, { error: 'BACKUP_UNAVAILABLE' });
  } finally {
    cleanup(uid);
  }
});

test('16) deliveredAt survives writes of the same version and is dropped for a new version', async () => {
  const uid = uidFor('delivered_carry');
  try {
    writeLecture(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED }));
    await postDelivered(uid, { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 42 });
    // a backup result and a restored backup (no deliveredAt in it) of the same version keep the record
    recordLectureBackupResult(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED }, { result: 'ok', chunks: 1 } as any);
    assert.equal(readLectureState(uid, DELIVERED_TODAY)?.deliveredAt, '2026-11-28T21:40:00.000Z');
    installBackupLectureWithoutAudio(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED }));
    const kept = readLectureState(uid, DELIVERED_TODAY)!;
    assert.equal(kept.deliveredAt, '2026-11-28T21:40:00.000Z');
    assert.equal(kept.tgMessageId, '42');
    // another version (regeneration) starts undelivered
    installBackupLectureWithoutAudio(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: '2026-11-28T22:30:00.000Z' }));
    const fresh = readLectureState(uid, DELIVERED_TODAY)!;
    assert.equal(fresh.deliveredAt, undefined);
    assert.equal(fresh.tgMessageId, undefined);
  } finally {
    cleanup(uid);
  }
});

test('17) listRecentDelivered lists ready delivered lectures of the last 3 KST days, newest first, with reviewMistakeIds', () => {
  const uid = uidFor('delivered_list');
  try {
    const mk = (date: string, extra: Partial<LectureState>) =>
      writeLecture(uid, date, lectureState(uid, date, { createdAt: `${date}T00:30:00.000Z`, ...extra }));
    mk('2026-11-29', { deliveredAt: '2026-11-28T21:40:00.000Z', reviewMistakeIds: ['a', 'b'] });
    mk('2026-11-28', { reviewMistakeIds: ['c'] }); // not delivered
    mk('2026-11-27', { deliveredAt: '2026-11-26T21:40:00.000Z', reviewMistakeIds: [] });
    mk('2026-11-26', { deliveredAt: '2026-11-25T21:40:00.000Z', reviewMistakeIds: ['old'] }); // outside the window
    assert.deepEqual(listRecentDelivered(uid, '2026-11-29'), [
      { date: '2026-11-29', createdAt: '2026-11-29T00:30:00.000Z', reviewMistakeIds: ['a', 'b'] },
      { date: '2026-11-27', createdAt: '2026-11-27T00:30:00.000Z', reviewMistakeIds: [] },
    ]);
    assert.equal(listRecentDelivered(uid, '2026-11-29', 4).length, 3);
    mk('2026-11-29', { status: 'failed', error: 'GENERATION_FAILED', deliveredAt: '2026-11-28T21:40:00.000Z' });
    assert.equal(listRecentDelivered(uid, '2026-11-29').some((e) => e.date === '2026-11-29'), false);
    assert.deepEqual(listRecentDelivered('test_sched_none_' + process.pid, '2026-11-29'), []);
  } finally {
    cleanup(uid);
    cleanup('test_sched_none_' + process.pid);
  }
});

test('18) gate r1: delivered is saved to the days backup, recorded on the backup after a cold start, and today.json carries createdAt', async () => {
  const { sanitizeReadyLectureForBackup } = await import('../server/feedStore.ts');
  const uid = uidFor('delivered_backup');
  try {
    // local state present: the recorded delivery is written to the backup (once; a repeat does not write again)
    writeLecture(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED, reviewMistakeIds: ['r1'] }));
    const saved: LectureState[] = [];
    const deps = (extra: Record<string, unknown> = {}) => ({
      loadFeed: async () => feedState(uid),
      today: DELIVERED_TODAY,
      now: Date.parse('2026-11-28T21:40:00.000Z'),
      saveLectureBackup: async (_s: string, st: LectureState) => { saved.push(st); },
      ...extra,
    });
    const a = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 7 }, a.res, deps());
    assert.equal(a.out.status, 200);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].deliveredAt, '2026-11-28T21:40:00.000Z');
    assert.equal(saved[0].tgMessageId, '7');
    const again = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 7 }, again.res, deps());
    assert.equal(saved.length, 1, 'idempotent repeat does not rewrite the backup');

    // the backup keeps the fields (restore copies them back into the local state)
    const clean = sanitizeReadyLectureForBackup({ ...saved[0], script: [{ kind: 'new', text: 'x' }] as any })!;
    assert.equal(clean.deliveredAt, '2026-11-28T21:40:00.000Z');
    assert.equal(clean.tgMessageId, '7');

    // cold start: no local file, the backup is ready and the same version -> recorded on the backup
    cleanup(uid);
    saved.length = 0;
    const backup = lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED });
    const cold = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: '9' }, cold.res,
      deps({ loadLectureBackup: async () => backup }));
    assert.equal(cold.out.status, 200);
    assert.equal((cold.out.body as any).alreadyRecorded, false);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].deliveredAt, '2026-11-28T21:40:00.000Z');
    assert.equal(saved[0].tgMessageId, '9');
    // cold start, backup already delivered -> 200 alreadyRecorded, no write; other version -> 409; backup down -> 503
    const rec = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 9 }, rec.res,
      deps({ loadLectureBackup: async () => ({ ...backup, deliveredAt: '2026-11-28T21:41:00.000Z' }) }));
    assert.equal(rec.out.status, 200);
    assert.equal((rec.out.body as any).alreadyRecorded, true);
    assert.equal(saved.length, 1);
    const mis = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: '2026-11-28T20:00:00.000Z', tgMessageId: 9 }, mis.res,
      deps({ loadLectureBackup: async () => backup }));
    assert.equal(mis.out.status, 409);
    const down = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 9 }, down.res,
      deps({ loadLectureBackup: async () => { throw new Error('down'); } }));
    assert.equal(down.out.status, 503);
    const none = fakeRes();
    await handleFeedDelivered('s'.repeat(48), { date: DELIVERED_TODAY, createdAt: DELIVERED_CREATED, tgMessageId: 9 }, none.res,
      deps({ loadLectureBackup: async () => null }));
    assert.equal(none.out.status, 404);

    // today.json: a ready lecture exposes its version so the box can report it back
    const dir = path.join(DATA_DIR, 'lectures', uid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${DELIVERED_TODAY}.mp3`), Buffer.from([0xff, 0xfb, 0x90, 0x00]));
    writeLecture(uid, DELIVERED_TODAY, lectureState(uid, DELIVERED_TODAY, { createdAt: DELIVERED_CREATED, audioFile: `${DELIVERED_TODAY}.mp3` } as any));
    const today = buildFeedToday(ai, feedState(uid), 'https://example.test', {
      date: DELIVERED_TODAY, now: Date.parse('2026-11-28T22:00:00.000Z'), genRemote: null,
    } as any);
    assert.equal(today.status, 'ready');
    assert.equal(today.createdAt, DELIVERED_CREATED);
  } finally {
    cleanup(uid);
  }
});
