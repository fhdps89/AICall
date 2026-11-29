import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  lectureRebuildInFlight,
  startLectureAudioRebuild,
  type LecturePcm,
  type LectureState,
} from '../server/lecture.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import {
  FEED_START_HOUR_KST,
  isBeforeFeedStartKst,
  buildFeedToday,
  buildFeedDiag,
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

test('2-3) buildFeedToday gates generation before 05:00 KST (none & TIMED_OUT) and starts at 05:01 KST', () => {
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
      JSON.stringify(lectureState(uid, date, { status: 'failed', error: 'TIMED_OUT' }))
    );
    const timedOutBefore5 = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: before5,
      startJob: () => {
        startCalls += 1;
        throw new Error('should not retry before 05:00');
      },
    });
    assert.equal(startCalls, 0);
    assert.equal(timedOutBefore5.status, 'waiting');
    assert.equal(timedOutBefore5.startsAt, `${date}T05:00:00+09:00`);
    assert.equal(timedOutBefore5.error, undefined);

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
  const after5 = Date.parse('2026-11-24T02:00:00.000Z');
  const uid = 'u_decision';
  const date = '2026-11-24';

  const stNovel = feedState(uid, {
    syncedAt: '2026-11-24T01:00:00.000Z',
    newMistakes: [
      { id: 'm1', myPhrase: 'a', naturalPhrase: 'b' },
      { id: 'm2', myPhrase: 'c', naturalPhrase: 'd' },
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
  const after5 = Date.parse('2026-11-24T02:00:00.000Z');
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
        { id: 'm1', myPhrase: 'a', naturalPhrase: 'b' },
        { id: 'm2', myPhrase: 'c', naturalPhrase: 'd' },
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
  const st = feedState(uid);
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
