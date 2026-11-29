import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  LECTURE_GEN_SKIPPED,
  LECTURE_JOB_TIMEOUT_MS,
  lectureAudioPath,
  lectureRebuildInFlight,
  readLectureState,
  restoreReadyLecture,
  startLectureJob,
  synthesizeGemini,
  type LectureGenerateScriptFn,
  type LectureMistakeInput,
  type LecturePcm,
  type LectureScriptItem,
  type LectureState,
  type LectureSynthesizeFn,
} from '../server/lecture.ts';
import {
  buildFeedDiag,
  buildFeedToday,
  ensureTodayLecture,
  type FeedSyncState,
} from '../server/feed.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import {
  applyGenRelease,
  decideGenAcquire,
  type GenControl,
  type GenRemote,
} from '../server/lectureGenGuard.ts';

const ai = {} as GoogleGenAI;

function uidFor(name: string): string {
  return `test_gencost_${name}_${process.pid}`;
}

function cleanup(uid: string) {
  fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
}

function twoInputs(): LectureMistakeInput[] {
  return [
    { id: 'm1', myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', createdAt: '2026-11-25T00:00:00.000Z' },
    { id: 'm2', myPhrase: 'He have a car', naturalPhrase: 'He has a car', createdAt: '2026-11-25T00:01:00.000Z' },
  ];
}

function twoScriptItems(): LectureScriptItem[] {
  return [
    {
      mistakeId: 'm1',
      kind: 'new',
      myPhrase: 'I go yesterday',
      naturalPhrase: 'I went yesterday',
      explanation: '과거 시제를 써야 해요.',
      dialogue: [{ speaker: 'Coach', line: 'I went yesterday.' }],
      meaningKo: '나는 어제 갔다',
      answerEnglish: 'I went yesterday',
    },
    {
      mistakeId: 'm2',
      kind: 'new',
      myPhrase: 'He have a car',
      naturalPhrase: 'He has a car',
      explanation: '3인칭 단수 현재형은 has를 써요.',
      dialogue: [{ speaker: 'Partner', line: 'He has a car.' }],
      meaningKo: '그는 차가 있다',
      answerEnglish: 'He has a car',
    },
  ];
}

function silentPcm(sec = 0.2): LecturePcm {
  return { data: Buffer.alloc(Math.round(24000 * sec) * 2), rate: 24000 };
}

const wavEncode: LectureEncodeFn = async (pcm, rate) => ({
  ext: 'wav',
  mime: 'audio/wav',
  buffer: wavFromPcm(pcm, rate),
});

function memoryGenRemote(initial?: GenControl) {
  let gc: GenControl = initial ? { ...initial } : { genCount: 0 };
  let acquireCalls = 0;
  let releaseCalls = 0;
  const remote: GenRemote = {
    async acquire(_date, req) {
      acquireCalls += 1;
      const d = decideGenAcquire(gc, req);
      if (!d.ok) return { ok: false, skip: d.skip, gc };
      gc = d.next;
      return { ok: true, gc };
    },
    async release(_date, rel) {
      releaseCalls += 1;
      gc = applyGenRelease(gc, rel);
    },
  };
  return {
    remote,
    getGc: () => gc,
    getAcquireCalls: () => acquireCalls,
    getReleaseCalls: () => releaseCalls,
  };
}

async function waitForJobSettled(
  uid: string,
  date: string,
  now?: number,
  timeoutMs = 2000
): Promise<LectureState | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = readLectureState(uid, date, now);
    if (st && st.status !== 'generating') return st;
    await new Promise((r) => setTimeout(r, 10));
  }
  return readLectureState(uid, date, now);
}

test('1) mid-segment failure followed by non-force retry delegates to rebuild and never re-synthesizes cached segments', async () => {
  const uid = uidFor('segcache');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  let scriptCalls = 0;
  const generateScriptFn: LectureGenerateScriptFn = async () => {
    scriptCalls += 1;
    return { title: '세그먼트 캐시 테스트', items, coachNote: '첫 문장. 둘째 문장.', tokens: 123 };
  };

  const firstOkTexts: string[] = [];
  const secondTexts: string[] = [];
  let speechCallNum = 0;
  let failOnce = true;
  let failText: string | null = null;

  const synthFn: LectureSynthesizeFn = async (_ai, _engine, text) => {
    if (failOnce) {
      speechCallNum += 1;
      // 4번째 호출의 조각은 이 작업 안에서 계속 실패한다(재시도 패스도 실패 → 작업 실패).
      if (speechCallNum === 4) failText = text;
      if (text === failText) {
        throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
      }
      firstOkTexts.push(text);
    } else {
      secondTexts.push(text);
    }
    return silentPcm(0.2);
  };

  try {
    startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn,
      synthesizeFn: synthFn,
      encodeFn: wavEncode,
    });
    const afterFirst = await waitForJobSettled(uid, date);
    assert.equal(afterFirst?.status, 'failed');
    assert.equal(afterFirst?.script?.length, 2);
    assert.equal(scriptCalls, 1);
    assert.ok(firstOkTexts.length >= 2);

    const segRoot = path.join(DATA_DIR, 'lectures', uid, 'segcache', date);
    assert.equal(fs.existsSync(segRoot), true);
    const fps = fs.readdirSync(segRoot);
    assert.equal(fps.length, 1);
    const cachedFiles = fs.readdirSync(path.join(segRoot, fps[0])).filter((f) => f.endsWith('.pcm'));
    assert.equal(cachedFiles.length, firstOkTexts.length);

    failOnce = false;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const second = startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn,
      synthesizeFn: synthFn,
      encodeFn: wavEncode,
      ignoreCooldown: true,
      onReady: () => readyResolve(),
    });
    assert.equal(second.status, 'ready');
    assert.equal(second.audioStatus, 'rebuilding');
    await lectureRebuildInFlight(uid, date);
    await readyPromise;

    assert.equal(scriptCalls, 1);
    const firstOkSet = new Set(firstOkTexts);
    for (const t of secondTexts) {
      assert.equal(firstOkSet.has(t), false, `segment should have been cached: ${t}`);
    }
    const finalSt = readLectureState(uid, date);
    assert.equal(finalSt?.status, 'ready');
    assert.equal(finalSt?.audioStatus, 'ready');
    assert.ok(lectureAudioPath(uid, date));
  } finally {
    cleanup(uid);
  }
});

test('2a) concurrent requests for same date (startLectureJob x2 + ensureTodayLecture) run 1 script and 1 TTS set', async () => {
  const uid = uidFor('concurrent_date');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  let scriptCalls = 0;
  let synthCalls = 0;

  let releaseFirstSynth!: () => void;
  const firstSynthStarted = new Promise<void>((r) => {
    const orig = () => r();
    void orig;
  });
  let markFirstSynth!: () => void;
  const gate1 = new Promise<void>((r) => { markFirstSynth = r; });
  const gate2 = new Promise<void>((r) => { releaseFirstSynth = r; });
  void firstSynthStarted;

  const st: FeedSyncState = {
    uid,
    secret: 'c'.repeat(48),
    quizCount: 1,
    newMistakes: inputs,
    reviewMistakes: [],
    syncedAt: '2026-11-25T00:00:00.000Z',
  };

  try {
    let readyResolve!: () => void;
    const readyDone = new Promise<void>((r) => { readyResolve = r; });

    const job1 = startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: '동시성 테스트', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => {
        synthCalls += 1;
        if (synthCalls === 1) {
          markFirstSynth();
          await gate2;
        }
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
      onReady: () => readyResolve(),
    });
    const job2 = startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: '동시성 테스트', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
    });
    const ensurePromise = ensureTodayLecture(ai, st, date, {
      loadBackup: async () => null,
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm(0.2);
      },
    });

    assert.equal(job1.createdAt, job2.createdAt);
    await gate1;
    releaseFirstSynth();
    await Promise.all([ensurePromise, readyDone]);

    assert.equal(scriptCalls, 1);
    // 2 items -> opening(1) + (body+answer)*2(4) + closing(1) + recap(1) = 7 calls (or 6 if no recap)
    assert.ok(synthCalls >= 6 && synthCalls <= 7, `expected 6..7 synth calls, got ${synthCalls}`);
    assert.equal(readLectureState(uid, date)?.status, 'ready');
  } finally {
    cleanup(uid);
  }
});

test('2b) foreign lease blocks script & TTS (0 calls), sets GEN_SKIPPED & diag genSkipReason=lease, and peekGenGate skips remote on buildFeedToday', async () => {
  const uid = uidFor('foreign_lease');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const nowMs = Date.parse('2026-11-25T02:00:00.000Z'); // 11:00 KST
  const untilIso = new Date(nowMs + 10 * 60 * 1000).toISOString();

  const mem = memoryGenRemote({
    genCount: 1,
    lease: {
      owner: 'other',
      token: 'tok-other',
      kind: 'job',
      until: untilIso,
    },
  });

  let scriptCalls = 0;
  let synthCalls = 0;
  let onFailedCalls = 0;

  try {
    startLectureJob(ai, uid, date, inputs, [], {
      now: nowMs,
      genRemote: mem.remote,
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: 'x', items: twoScriptItems(), coachNote: 'a. b.' };
      },
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm();
      },
      onFailed: () => {
        onFailedCalls += 1;
      },
    });

    const afterJob = await waitForJobSettled(uid, date, nowMs);
    assert.equal(afterJob?.status, 'failed');
    assert.equal(afterJob?.error, LECTURE_GEN_SKIPPED);
    assert.equal(scriptCalls, 0);
    assert.equal(synthCalls, 0);
    assert.equal(onFailedCalls, 0);

    const backup: LectureState = {
      uid,
      date,
      status: 'ready',
      title: '백업',
      script: twoScriptItems(),
      coachNote: '첫 문장. 둘째 문장.',
      newMistakeIds: ['m1', 'm2'],
      reviewMistakeIds: [],
      ttsEngine: 'gemini',
      createdAt: new Date(nowMs - 60_000).toISOString(),
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    };
    const restored = restoreReadyLecture(ai, uid, date, backup, {
      now: nowMs,
      genRemote: mem.remote,
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm();
      },
      encodeFn: wavEncode,
    });
    assert.equal(restored?.error, LECTURE_GEN_SKIPPED);
    assert.equal(synthCalls, 0);

    const st: FeedSyncState = {
      uid,
      secret: 'f'.repeat(48),
      quizCount: 1,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date(nowMs).toISOString(),
    };
    const diag = buildFeedDiag(st, { date, now: nowMs });
    assert.equal(diag.genSkipReason, 'lease');
    assert.equal(diag.genBlockedUntil, untilIso);
    assert.equal(diag.genLeaseMode, 'firestore');

    const lectureFile = path.join(DATA_DIR, 'lectures', uid, `${date}.json`);
    if (fs.existsSync(lectureFile)) {
      const disk = JSON.parse(fs.readFileSync(lectureFile, 'utf8'));
      disk.audioRetryAfter = new Date(nowMs - 1000).toISOString();
      fs.writeFileSync(lectureFile, JSON.stringify(disk, null, 2));
    }
    const acqBefore = mem.getAcquireCalls();
    let startJobCalls = 0;
    buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: nowMs,
      genRemote: mem.remote,
      startJob: (a, u, d, n, r, o) => {
        startJobCalls += 1;
        return startLectureJob(a, u, d, n, r, { ...o, now: nowMs, genRemote: mem.remote });
      },
    });
    assert.equal(startJobCalls, 1);
    assert.equal(mem.getAcquireCalls(), acqBefore);
    assert.equal(scriptCalls, 0);
    assert.equal(synthCalls, 0);
  } finally {
    cleanup(uid);
  }
});

test('3) restart simulation: wiped .data + text & audio backup -> 0 TTS, 0 script, 0 startJob, dailyGenCount unchanged', async () => {
  const uid = uidFor('restart_sim');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  const nowMs = Date.parse('2026-11-25T02:00:00.000Z');
  let scriptCalls = 0;
  let synthCalls = 0;

  try {
    let readyResolve!: () => void;
    const readyDone = new Promise<void>((r) => { readyResolve = r; });
    startLectureJob(ai, uid, date, inputs, [], {
      now: nowMs,
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: '백업 복원 테스트', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
      onReady: () => readyResolve(),
    });
    await readyDone;
    const built = readLectureState(uid, date)!;
    assert.equal(built.status, 'ready');

    // Simulate container restart wiping .data/lectures/{uid}
    cleanup(uid);
    const scriptBefore = scriptCalls;
    const synthBefore = synthCalls;

    const st: FeedSyncState = {
      uid,
      secret: 'r'.repeat(48),
      quizCount: 2,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date(nowMs - 60_000).toISOString(),
    };
    const diagBefore = buildFeedDiag(st, { date, now: nowMs });
    assert.equal(diagBefore.dailyGenCount, 0);

    const backedUp: LectureState = {
      ...built,
      audioBackupId: 'bak-restart-1',
      audioChunks: 1,
    };
    const mp3Buf = Buffer.from('ID3-fake-mp3-audio');

    await ensureTodayLecture(ai, st, date, {
      now: nowMs,
      loadBackup: async () => backedUp,
      loadAudio: async () => ({
        status: 'ok',
        ext: 'mp3',
        mime: 'audio/mpeg',
        buffer: mp3Buf,
        durationSec: 362,
      }),
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm();
      },
    });

    let startJobCalls = 0;
    const today = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: nowMs,
      startJob: (...args) => {
        startJobCalls += 1;
        return startLectureJob(...args);
      },
    });

    assert.equal(scriptCalls, scriptBefore);
    assert.equal(synthCalls, synthBefore);
    assert.equal(startJobCalls, 0);
    assert.equal(today.status, 'ready');
    assert.ok(today.audioUrl?.endsWith(`/audio/${date}.mp3`));
    const diagAfter = buildFeedDiag(st, { date, now: nowMs });
    assert.equal(diagAfter.dailyGenCount, 0);
  } finally {
    cleanup(uid);
  }
});

test('3b) INTERRUPTED with local script delegates to rebuild with 0 generateScript calls and uses cached segments', async () => {
  const uid = uidFor('interrupted_resume');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  const nowMs = Date.parse('2026-11-25T02:00:00.000Z');

  try {
    let scriptCalls = 0;
    let firstSpeech = true;
    let failText: string | null = null;
    const firstTexts: string[] = [];

    // 1st run writes script checkpoint then fails on 3rd speech segment
    let calls1 = 0;
    startLectureJob(ai, uid, date, inputs, [], {
      now: nowMs,
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: '중단 재개 테스트', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async (_ai, _e, text) => {
        calls1 += 1;
        if (firstSpeech && calls1 === 3) failText = text;
        if (firstSpeech && text === failText) {
          throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
        }
        firstTexts.push(text);
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
    });
    await waitForJobSettled(uid, date, nowMs);
    firstSpeech = false;

    // Rewrite local file to simulate process crash mid-job ('generating' with script on disk, no running in memory)
    const saved = readLectureState(uid, date, nowMs)!;
    assert.equal(saved.script?.length, 2);
    fs.writeFileSync(
      path.join(DATA_DIR, 'lectures', uid, `${date}.json`),
      JSON.stringify({ ...saved, status: 'generating', error: undefined })
    );

    const st: FeedSyncState = {
      uid,
      secret: 'i'.repeat(48),
      quizCount: 1,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date(nowMs).toISOString(),
    };
    const synth2Texts: string[] = [];
    const today = buildFeedToday(ai, st, 'https://example.test', {
      date,
      now: nowMs,
      startJob: (a, u, d, n, r, o) =>
        startLectureJob(a, u, d, n, r, {
          ...o,
          onReady: undefined,
          onFailed: undefined,
          generateScriptFn: async () => {
            scriptCalls += 1;
            return { title: 'should-not-run', items, coachNote: 'a. b.' };
          },
          synthesizeFn: async (_ai, _e, text) => {
            synth2Texts.push(text);
            return silentPcm(0.2);
          },
          encodeFn: wavEncode,
        }),
    });

    assert.equal(today.status, 'ready');
    assert.equal(today.audioRestoring, true);
    await lectureRebuildInFlight(uid, date);

    assert.equal(scriptCalls, 1);
    const cachedSet = new Set(firstTexts);
    for (const t of synth2Texts) {
      assert.equal(cachedSet.has(t), false);
    }
    assert.equal(readLectureState(uid, date)?.audioStatus, 'ready');
  } finally {
    cleanup(uid);
  }
});


test('3c) TIMED_OUT with a still-running job and script checkpoint delegates to rebuild (generateScript 0)', async () => {
  const uid = uidFor('timedout_delegate');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  const createdAtMs = Date.now() - LECTURE_JOB_TIMEOUT_MS - 5_000;
  let scriptCalls = 0;
  let synthCalls = 0;
  try {
    startLectureJob(ai, uid, date, inputs, [], {
      now: createdAtMs,
      jobTimeoutMs: 60 * 60 * 1000,
      runJobFn: async (_ai, _state, _newList, _reviewList, ctx) => {
        await new Promise<void>((_, reject) => {
          const onAbort = () => reject(new Error('lecture job superseded'));
          if (ctx?.signal.aborted) {
            onAbort();
            return;
          }
          ctx?.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const file = path.join(DATA_DIR, 'lectures', uid, `${date}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.script = items;
    disk.title = '중단';
    disk.coachNote = '첫 문장. 둘째 문장.';
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));

    const viewed = readLectureState(uid, date);
    assert.equal(viewed?.status, 'failed');
    assert.equal(viewed?.error, 'TIMED_OUT');

    let readyResolve!: () => void;
    const readyDone = new Promise<void>((r) => { readyResolve = r; });
    const second = startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: 'x', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => {
        synthCalls += 1;
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
      ignoreCooldown: true,
      onReady: () => readyResolve(),
    });
    assert.equal(second.audioStatus, 'rebuilding');
    await lectureRebuildInFlight(uid, date);
    await readyDone;
    assert.equal(scriptCalls, 0);
    assert.ok(synthCalls > 0);
    assert.equal(readLectureState(uid, date)?.status, 'ready');
  } finally {
    cleanup(uid);
  }
});

test('4) daily cap exceeded skips script/TTS (0 calls), preserves ready lecture/audio, and records diag cap fields (local and remote)', async () => {
  const uidLocal = uidFor('cap_local');
  const uidRemote = uidFor('cap_remote');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();
  const nowMs = Date.parse('2026-11-25T02:00:00.000Z');
  const prevCap = process.env.LECTURE_DAILY_GEN_CAP;

  try {
    process.env.LECTURE_DAILY_GEN_CAP = '1';
    let calls = 0;
    let readyResolve!: () => void;
    const readyDone = new Promise<void>((r) => { readyResolve = r; });

    startLectureJob(ai, uidLocal, date, inputs, [], {
      now: nowMs,
      generateScriptFn: async () => {
        calls += 1;
        return { title: '상한 테스트', items, coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => {
        calls += 1;
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
      onReady: () => readyResolve(),
    });
    await readyDone;
    const callsAfterFirst = calls;
    const audioBefore = lectureAudioPath(uidLocal, date);
    assert.ok(audioBefore);

    const blocked = startLectureJob(ai, uidLocal, date, inputs, [], {
      force: true,
      now: nowMs,
      generateScriptFn: async () => {
        calls += 1;
        return { title: 'blocked', items, coachNote: 'a. b.' };
      },
      synthesizeFn: async () => {
        calls += 1;
        return silentPcm();
      },
      encodeFn: wavEncode,
    });

    assert.equal(calls, callsAfterFirst);
    assert.equal(blocked.status, 'ready');
    assert.equal(blocked.title, '상한 테스트');
    assert.ok(fs.existsSync(audioBefore!));

    const stLocal: FeedSyncState = {
      uid: uidLocal,
      secret: 'a'.repeat(48),
      quizCount: 0,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date(nowMs).toISOString(),
    };
    const diagLocal = buildFeedDiag(stLocal, { date, now: nowMs });
    assert.equal(diagLocal.dailyGenCount, 1);
    assert.equal(diagLocal.dailyGenCap, 1);
    assert.equal(diagLocal.genSkipReason, 'daily_cap');

    // Remote cap = 2 with gc.genCount = 2
    process.env.LECTURE_DAILY_GEN_CAP = '2';
    const mem = memoryGenRemote({ genCount: 2 });
    let remoteCalls = 0;
    startLectureJob(ai, uidRemote, date, inputs, [], {
      now: nowMs,
      genRemote: mem.remote,
      generateScriptFn: async () => {
        remoteCalls += 1;
        return { title: 'blocked', items, coachNote: 'a. b.' };
      },
      synthesizeFn: async () => {
        remoteCalls += 1;
        return silentPcm();
      },
    });
    const afterRemote = await waitForJobSettled(uidRemote, date, nowMs);
    assert.equal(remoteCalls, 0);
    assert.equal(afterRemote?.status, 'failed');
    assert.equal(afterRemote?.error, LECTURE_GEN_SKIPPED);

    const stRemote: FeedSyncState = { ...stLocal, uid: uidRemote };
    const diagRemote = buildFeedDiag(stRemote, { date, now: nowMs });
    assert.equal(diagRemote.dailyGenCount, 2);
    assert.equal(diagRemote.dailyGenCap, 2);
    assert.equal(diagRemote.genSkipReason, 'daily_cap');
  } finally {
    if (prevCap === undefined) delete process.env.LECTURE_DAILY_GEN_CAP;
    else process.env.LECTURE_DAILY_GEN_CAP = prevCap;
    cleanup(uidLocal);
    cleanup(uidRemote);
  }
});

test('5) 429 & AUTH fail immediately with 0 retries, set 2m/6h cooldown in state and gen file, block buildFeedToday, allow ignoreCooldown', async () => {
  const uid429 = uidFor('cd_429');
  const uidAuth = uidFor('cd_auth');
  const date = '2026-11-25';
  const inputs = twoInputs();
  const items = twoScriptItems();

  // Direct synthesizeGemini check: 429 and 403 -> 1 generateContent call, 0 sleeps
  for (const status of [429, 403]) {
    let genCalls = 0;
    const sleeps: number[] = [];
    await assert.rejects(
      synthesizeGemini(
        {
          models: {
            generateContent: async () => {
              genCalls += 1;
              throw Object.assign(new Error(status === 429 ? 'RESOURCE_EXHAUSTED' : 'PERMISSION_DENIED'), { status });
            },
          },
        } as unknown as GoogleGenAI,
        'Coach: hello',
        false,
        undefined,
        { sleepFn: async (ms) => { sleeps.push(ms); }, flex: false }
      )
    );
    assert.equal(genCalls, 1);
    assert.deepEqual(sleeps, []);
  }

  try {
    // Job path: 429 on TTS -> 2 min cooldown
    let synth429 = 0;
    startLectureJob(ai, uid429, date, inputs, [], {
      generateScriptFn: async () => ({ title: '429 테스트', items, coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        synth429 += 1;
        throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
      },
      encodeFn: wavEncode,
    });
    const st429 = await waitForJobSettled(uid429, date);
    assert.equal(st429?.status, 'failed');
    assert.equal(st429?.audioError?.code, 'QUOTA');
    const gen429 = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'lectures', uid429, `${date}.gen.json`), 'utf8')
    );
    assert.equal(gen429.cooldownUntil, st429?.audioRetryAfter);
    const retry429Ms = Date.parse(st429!.audioRetryAfter!) - Date.parse(st429!.updatedAt);
    // per-minute 429 without a server hint: short cooldown (2 min), not 30 min (2026-11-29 redesign)
    assert.ok(retry429Ms >= 115 * 1000 && retry429Ms <= 125 * 1000);

    // Job path: 403 AUTH on script -> 6h cooldown
    startLectureJob(ai, uidAuth, date, inputs, [], {
      generateScriptFn: async () => {
        throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
      },
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
    });
    const stAuth = await waitForJobSettled(uidAuth, date);
    assert.equal(stAuth?.status, 'failed');
    assert.equal(stAuth?.audioError?.code, 'AUTH');
    const genAuth = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'lectures', uidAuth, `${date}.gen.json`), 'utf8')
    );
    assert.equal(genAuth.cooldownUntil, stAuth?.audioRetryAfter);
    const retryAuthMs = Date.parse(stAuth!.audioRetryAfter!) - Date.parse(stAuth!.updatedAt);
    assert.ok(retryAuthMs >= 5.9 * 3600 * 1000 && retryAuthMs <= 6.1 * 3600 * 1000);

    // Next buildFeedToday (at 11:00 KST on same day) must make 0 spy calls
    const feed429: FeedSyncState = {
      uid: uid429,
      secret: 'q'.repeat(48),
      quizCount: 0,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date().toISOString(),
    };
    const lecture429 = path.join(DATA_DIR, 'lectures', uid429, `${date}.json`);
    const disk429 = JSON.parse(fs.readFileSync(lecture429, 'utf8'));
    disk429.audioRetryAfter = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(lecture429, JSON.stringify(disk429, null, 2));
    const synthBeforeFeed = synth429;
    let feedStartCalls = 0;
    // Wall-clock independent: before 05:00 KST the feed waits, so move "now" past the gate
    // (never earlier than the real clock, so audioRetryAfter above stays in the past).
    const kstHourNow = new Date(Date.now() + 9 * 3600_000).getUTCHours();
    const feedNow = kstHourNow < 5 ? Date.now() + (5 - kstHourNow) * 3600_000 : Date.now();
    buildFeedToday(ai, feed429, 'https://example.test', {
      date,
      now: feedNow,
      startJob: (a, u, d, n, r, o) => {
        feedStartCalls += 1;
        return startLectureJob(a, u, d, n, r, {
          ...o,
          now: Date.now(), // cooldown is checked against the real clock, not the shifted feed gate time
          synthesizeFn: async () => {
            synth429 += 1;
            return silentPcm();
          },
        });
      },
    });
    assert.equal(feedStartCalls, 1);
    assert.equal(synth429, synthBeforeFeed);
    // Also verify non-force startLectureJob is blocked by cooldown regardless of time-of-day
    startLectureJob(ai, uid429, date, inputs, [], {
      generateScriptFn: async () => {
        synth429 += 1;
        return { title: 'blocked', items, coachNote: 'a. b.' };
      },
      synthesizeFn: async () => {
        synth429 += 1;
        return silentPcm();
      },
    });
    assert.equal(synth429, synthBeforeFeed);

    // ignoreCooldown: true passes gate and succeeds
    let readyResolve!: () => void;
    const readyDone = new Promise<void>((r) => { readyResolve = r; });
    startLectureJob(ai, uid429, date, inputs, [], {
      force: true,
      ignoreCooldown: true,
      generateScriptFn: async () => ({ title: '복구', items, coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        synth429 += 1;
        return silentPcm(0.2);
      },
      encodeFn: wavEncode,
      onReady: () => readyResolve(),
    });
    await readyDone;
    assert.ok(synth429 > synthBeforeFeed);
    assert.equal(readLectureState(uid429, date)?.status, 'ready');
  } finally {
    cleanup(uid429);
    cleanup(uidAuth);
  }
});

test('6) 0-billable-call failure (first call 429) refunds dailyGenCount back to 0', async () => {
  const uid = uidFor('refund_zero');
  const date = '2026-11-25';
  const inputs = twoInputs();

  try {
    startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn: async () => {
        throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
      },
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
    });
    const failed = await waitForJobSettled(uid, date);
    assert.equal(failed?.status, 'failed');

    const st: FeedSyncState = {
      uid,
      secret: 'z'.repeat(48),
      quizCount: 0,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date().toISOString(),
    };
    const diag = buildFeedDiag(st, { date });
    assert.equal(diag.dailyGenCount, 0);
  } finally {
    cleanup(uid);
  }
});

test('6b) every TTS call times out (possibly billed) -> the generation is NOT refunded, the daily count stays 1', async () => {
  const uid = uidFor('refund_timeouts');
  const date = '2026-11-25';
  const inputs = twoInputs();
  try {
    startLectureJob(ai, uid, date, inputs, [], {
      generateScriptFn: async () => ({ title: 't', items: [], coachNote: '첫 문장. 둘째 문장.' } as any),
      synthesizeFn: async () => {
        throw Object.assign(new Error('lecture TTS timed out after 90000ms'), { name: 'TimeoutError', attempts: 3 });
      },
      encodeFn: wavEncode,
    });
    const failed = await waitForJobSettled(uid, date);
    assert.equal(failed?.status, 'failed');
    const st: FeedSyncState = {
      uid,
      secret: 'z'.repeat(48),
      quizCount: 0,
      newMistakes: inputs,
      reviewMistakes: [],
      syncedAt: new Date().toISOString(),
    };
    assert.equal(buildFeedDiag(st, { date }).dailyGenCount, 1, 'timed-out calls may have been billed: no refund');
  } finally {
    cleanup(uid);
  }
});

// ---------------------------------------------------------------------------
// PR-11 (LG-08, LG-11, LG-12, LG-14): script timeout/empty counted, Flex failure counted, renew budget stop,
// JOB_TIMEOUT ladder, droppedIds
// ---------------------------------------------------------------------------
import { ServiceTier } from '@google/genai';
import {
  generateScript,
  lectureGenDiag,
  previousLectureInputNewIds,
  startLectureAudioRebuild,
} from '../server/lecture.ts';
import { LECTURE_EST_MAX_SEC, LECTURE_MAX_SEC_HARD } from '../server/lectureDuration.ts';
import {
  AUDIO_COOLDOWN_DEFAULT_MS,
  classifyLectureAudioError,
  cooldownMsFor,
  retryableFor,
} from '../server/lectureAudioError.ts';
import {
  acquireGenSlot,
  applyGenRenew,
  LECTURE_DAILY_CALLS_PER_GEN,
  genCallBudget,
} from '../server/lectureGenGuard.ts';
import { resetLectureTtsFlexStateForTest } from '../server/lecture.ts';

function stFor(uid: string, inputs = twoInputs()): FeedSyncState {
  return { uid, secret: 'z'.repeat(48), quizCount: 0, newMistakes: inputs, reviewMistakes: [], syncedAt: new Date().toISOString() };
}

test('LG-08 generateScript: the 90 s step has its own abort, the timeout cancels the request', async () => {
  const captured: any[] = [];
  const fakeAi = {
    models: {
      generateContent: (req: any) => {
        captured.push(req);
        // a request that only ends when it is aborted
        return new Promise((_res, rej) => req.config.abortSignal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    generateScript(fakeAi, '2026-11-25', twoInputs(), [], undefined, { stepTimeoutMs: 30 }),
    /lecture script timed out after 30ms/
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0].config.abortSignal.aborted, true, 'the request was aborted, not left running');
  // the job's own signal still cancels it too
  const jobAc = new AbortController();
  const p = generateScript(fakeAi, '2026-11-25', twoInputs(), [], jobAc.signal, { stepTimeoutMs: 5_000 });
  setTimeout(() => jobAc.abort(), 10);
  await assert.rejects(p);
  assert.equal(captured[1].config.abortSignal.aborted, true);
});

test('LG-08: a script call that timed out or came back empty counts as a call (no refund); a 429 still refunds', async () => {
  const date = '2026-11-25';
  const cases: Array<[string, () => Promise<never>, number, number]> = [
    ['timeout', async () => { throw new Error('lecture script timed out after 90000ms'); }, 1, 1],
    ['empty', async () => { throw new Error('대본 생성 결과가 비어 있습니다.'); }, 1, 1],
    ['429', async () => { throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }); }, 0, 0],
  ];
  for (const [name, fn, genCount, callCount] of cases) {
    const uid = uidFor(`script_${name}`);
    try {
      startLectureJob(ai, uid, date, twoInputs(), [], {
        generateScriptFn: fn as unknown as LectureGenerateScriptFn,
        synthesizeFn: async () => silentPcm(),
        encodeFn: wavEncode,
      });
      const failed = await waitForJobSettled(uid, date);
      assert.equal(failed?.status, 'failed', name);
      const diag = lectureGenDiag(uid, date);
      assert.equal(diag.dailyGenCount, genCount, `${name}: genCount`);
      assert.equal(diag.dailyCallCount ?? 0, callCount, `${name}: callCount`);
    } finally {
      cleanup(uid);
    }
  }
});

test('LG-08: a failed Flex try is a request; flex ok = 1 request, flex failed + standard ok = 2, flex failed + all standard failed carries flexRequests', async () => {
  const audio = () => ({
    candidates: [{ content: { parts: [{ inlineData: { data: Buffer.alloc(4800).toString('base64'), mimeType: 'audio/L16;rate=24000' } }] } }],
  });
  const mk = (onFlex: () => any, onStd: () => any) =>
    ({ models: { generateContent: async (req: any) => (req.config?.serviceTier === ServiceTier.FLEX ? onFlex() : onStd()) } }) as unknown as GoogleGenAI;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    resetLectureTtsFlexStateForTest();
    const ok = await synthesizeGemini(mk(() => audio(), () => audio()), 'Coach: a', false, undefined, { sleepFn: async () => {} });
    assert.equal(ok.requests, undefined, 'flex worked: one request, nothing extra');

    resetLectureTtsFlexStateForTest();
    const flexFailed = await synthesizeGemini(
      mk(() => { throw Object.assign(new Error('boom'), { status: 500 }); }, () => audio()),
      'Coach: b', false, undefined, { sleepFn: async () => {} }
    );
    assert.equal(flexFailed.requests, 2, 'the failed flex try + the standard request');

    resetLectureTtsFlexStateForTest();
    const err: any = await synthesizeGemini(
      mk(() => { throw Object.assign(new Error('boom'), { status: 500 }); }, () => { throw Object.assign(new Error('no'), { status: 429 }); }),
      'Coach: c', false, undefined, { sleepFn: async () => {} }
    ).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.flexRequests, 1);
  } finally {
    console.warn = origWarn;
    resetLectureTtsFlexStateForTest();
  }
});

test('LG-08: in a job, the Flex request is added to the billed calls (requests: 2 per segment -> 2 calls per segment)', async () => {
  const uid = uidFor('flex_count');
  const date = '2026-11-25';
  let synth = 0;
  try {
    startLectureJob(ai, uid, date, twoInputs(), [], {
      generateScriptFn: async () => ({ title: 't', items: twoScriptItems(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        synth += 1;
        return { ...silentPcm(), requests: 2 };
      },
      encodeFn: wavEncode,
    });
    const done = await waitForJobSettled(uid, date);
    assert.equal(done?.status, 'ready');
    assert.ok(synth > 0);
    assert.equal(lectureGenDiag(uid, date).dailyCallCount, 1 + 2 * synth, 'script call + 2 per synthesized segment');
  } finally {
    cleanup(uid);
  }
});

function renewRemote(initial: GenControl = { genCount: 0 }) {
  let gc: GenControl = { ...initial };
  const renews: number[] = [];
  const remote: GenRemote = {
    async acquire(_d, req) {
      const d = decideGenAcquire(gc, req);
      if (!d.ok) return { ok: false, skip: d.skip, gc };
      gc = d.next;
      return { ok: true, gc };
    },
    async release(_d, rel) {
      gc = applyGenRelease(gc, rel);
    },
    async renew(_d, req) {
      const r = applyGenRenew(gc, req);
      if (!r.ok) return { status: 'lost' as const };
      gc = r.next;
      renews.push(req.calls ?? 0);
      return { status: 'ok' as const, callCount: gc.callCount };
    },
  };
  return { remote, get: () => gc, renews };
}

test('LG-14 slot.renew: sends the calls made so far to the remote, flags overBudget at the budget, release adds only the rest', async () => {
  const uid = uidFor('renew_calls');
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const date = '2026-11-25';
  const T0 = Date.parse('2026-11-25T01:00:00.000Z');
  const mem = renewRemote();
  try {
    const a = await acquireGenSlot(dir, date, { kind: 'job', ttlMs: 60_000, remote: mem.remote, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    const budget = genCallBudget({ cap: 2 });
    assert.equal(budget, 2 * LECTURE_DAILY_CALLS_PER_GEN);
    a.slot.billable.calls = 10;
    assert.equal(await a.slot.renew(T0 + 60_000), true);
    assert.equal(mem.get().callCount, 10, 'remote has the 10 calls already');
    assert.equal(a.slot.overBudget, false);
    a.slot.billable.calls = 14;
    await a.slot.renew(T0 + 120_000);
    assert.deepEqual(mem.renews, [10, 4], 'only the new calls are sent each time');
    assert.equal(mem.get().callCount, 14);
    a.slot.billable.calls = budget + 5;
    assert.equal(await a.slot.renew(T0 + 180_000), true, 'still our lease');
    assert.equal(a.slot.overBudget, true, 'the day reached its call budget');
    a.slot.billable.calls = budget + 7;
    await a.slot.release({ success: false, code: 'CALL_BUDGET', now: T0 + 200_000 });
    assert.equal(mem.get().callCount, budget + 7, 'release adds only the 2 not yet counted, nothing twice');
    const diag = lectureGenDiag(uid, date, T0 + 200_000);
    assert.equal(diag.dailyCallCount, budget + 7, 'local file agrees');
  } finally {
    cleanup(uid);
  }
});

test('LG-14 (gate r1): a release during a slow renew waits for it and never sends the same calls twice', async () => {
  const uid = uidFor('renew_race');
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const date = '2026-11-25';
  const T0 = Date.parse('2026-11-25T01:00:00.000Z');
  const mem = renewRemote();
  const slowRenew = mem.remote.renew!;
  let releaseRenew: () => void = () => {};
  const gate = new Promise<void>((r) => { releaseRenew = r; });
  // the remote applies the renew at once, but its answer is slow (the release starts before it arrives)
  (mem.remote as any).renew = async (d: string, req: any) => { const r = await slowRenew(d, req); await gate; return r; };
  try {
    const a = await acquireGenSlot(dir, date, { kind: 'job', ttlMs: 60_000, remote: mem.remote, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    a.slot.billable.calls = 10;
    const renewing = a.slot.renew(T0 + 60_000);
    const releasing = a.slot.release({ success: true, now: T0 + 61_000 });
    await new Promise((r) => setTimeout(r, 10));
    releaseRenew();
    await Promise.all([renewing, releasing]);
    assert.equal(mem.get().callCount, 10, 'the 10 calls are counted once on the remote');
  } finally {
    cleanup(uid);
  }
});

test('LG-14 slot.renew: other calls of the day count too (a nearly used budget stops the job at the first heartbeat)', async () => {
  const uid = uidFor('renew_other');
  const dir = path.join(DATA_DIR, 'lectures', uid);
  const date = '2026-11-25';
  const T0 = Date.parse('2026-11-25T01:00:00.000Z');
  const budget = genCallBudget({ cap: 2 });
  const mem = renewRemote({ genCount: 0, callCount: budget - 2 });
  try {
    const a = await acquireGenSlot(dir, date, { kind: 'job', ttlMs: 60_000, remote: mem.remote, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    a.slot.billable.calls = 1;
    await a.slot.renew(T0 + 60_000);
    assert.equal(a.slot.overBudget, false);
    a.slot.billable.calls = 2;
    await a.slot.renew(T0 + 120_000);
    assert.equal(a.slot.overBudget, true);
  } finally {
    cleanup(uid);
  }
});

test('LG-14 end to end: a job that reaches the daily call budget mid-run stops (CALL_BUDGET) instead of finishing every segment', async () => {
  const uid = uidFor('budget_stop');
  const date = '2026-11-25';
  const budget = genCallBudget({ cap: 2 });
  const mem = renewRemote({ genCount: 0, callCount: budget - 2 }); // 2 calls left: the script + one segment
  let synth = 0;
  let ready = false;
  try {
    startLectureJob(ai, uid, date, twoInputs(), [], {
      generateScriptFn: async () => ({ title: 't', items: twoScriptItems(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        synth += 1;
        await new Promise((r) => setTimeout(r, 60));
        return silentPcm();
      },
      encodeFn: wavEncode,
      genRemote: mem.remote,
      leaseBeatMs: 15,
      onReady: () => { ready = true; },
    });
    const done = await waitForJobSettled(uid, date, undefined, 4000);
    assert.equal(done?.status, 'failed');
    assert.equal(done?.audioError?.code, 'CALL_BUDGET');
    assert.equal(ready, false);
    assert.ok(synth < 12, `stopped early, ${synth} TTS calls`);
    const callsAtStop = mem.get().callCount ?? 0;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(mem.get().callCount, callsAtStop, 'nothing is billed after the stop');
    assert.ok(callsAtStop >= budget, 'the remote day count includes this job calls');
    // the gate now refuses a new job for the day (daily_cap)
    const diag = lectureGenDiag(uid, date);
    assert.equal(diag.genSkipReason, 'daily_cap');
  } finally {
    cleanup(uid);
  }
});

test('LG-12: JOB_TIMEOUT is its own code on the retry ladder (30 s, 5 min, 30 min), not REBUILD_TIMEOUT', () => {
  const job = classifyLectureAudioError(new Error('lecture job timed out after 900000ms'), { stage: 'script' });
  assert.equal(job.code, 'JOB_TIMEOUT');
  assert.equal(classifyLectureAudioError(new Error('audio rebuild timed out after 1800000ms')).code, 'REBUILD_TIMEOUT');
  assert.equal(retryableFor('JOB_TIMEOUT'), true);
  assert.equal(cooldownMsFor('JOB_TIMEOUT', { failStreak: 1 }), 30_000);
  assert.equal(cooldownMsFor('JOB_TIMEOUT', { failStreak: 2 }), 300_000);
  assert.equal(cooldownMsFor('JOB_TIMEOUT', { failStreak: 3 }), AUDIO_COOLDOWN_DEFAULT_MS);
  assert.equal(classifyLectureAudioError(new Error('lecture call budget exceeded')).code, 'CALL_BUDGET');
});

test('LG-12: after a job timeout the feed waits for the ladder cooldown; after INTERRUPTED (restart) it retries at once', async () => {
  const uid = uidFor('timeout_ladder');
  const date = '2026-11-25';
  const kst10 = Date.parse(`${date}T01:00:00.000Z`); // 10:00 KST, after the 05:00 gate
  try {
    startLectureJob(ai, uid, date, twoInputs(), [], { jobTimeoutMs: 40, runJobFn: () => new Promise(() => {}) });
    await new Promise((r) => setTimeout(r, 120));
    const failed = readLectureState(uid, date);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.error, 'TIMED_OUT', 'the feed contract (PR-01) keeps this error string');
    assert.equal(failed?.audioError?.code, 'JOB_TIMEOUT');
    const waitMs = Date.parse(failed!.audioRetryAfter!) - Date.parse(failed!.updatedAt);
    assert.ok(waitMs >= 25_000 && waitMs <= 35_000, `first rung is 30 s, got ${waitMs}`);

    // Re-date the failure to 10:00 KST so the 05:00 gate does not depend on when the suite runs.
    const file = path.join(DATA_DIR, 'lectures', uid, `${date}.json`);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.updatedAt = new Date(kst10).toISOString();
    disk.audioRetryAfter = new Date(kst10 + 30_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(disk));
    const retryAfter = kst10 + 30_000;
    let starts = 0;
    const startJob = ((..._a: any[]) => { starts += 1; return readLectureState(uid, date)!; }) as any;
    buildFeedToday(ai, stFor(uid), 'https://example.test', { date, now: retryAfter - 1000, startJob, genRemote: null });
    assert.equal(starts, 0, 'cooldown not over: no new job');
    buildFeedToday(ai, stFor(uid), 'https://example.test', { date, now: retryAfter + 1000, startJob, genRemote: null });
    assert.equal(starts, 1, 'cooldown over: retried');

    // INTERRUPTED: a "generating" file with no running job (server restart) is retried at once
    const uid2 = uidFor('interrupted_now');
    const dir2 = path.join(DATA_DIR, 'lectures', uid2);
    fs.mkdirSync(dir2, { recursive: true });
    const nowIso = new Date(kst10).toISOString();
    fs.writeFileSync(path.join(dir2, `${date}.json`), JSON.stringify({ uid: uid2, date, status: 'generating', newMistakeIds: [], reviewMistakeIds: [], ttsEngine: 'gemini', createdAt: nowIso, updatedAt: nowIso }));
    let starts2 = 0;
    try {
      buildFeedToday(ai, stFor(uid2), 'https://example.test', {
        date, now: kst10, genRemote: null,
        startJob: ((..._a: any[]) => { starts2 += 1; return readLectureState(uid2, date)!; }) as any,
      });
      assert.equal(starts2, 1);
    } finally {
      cleanup(uid2);
    }
  } finally {
    cleanup(uid);
  }
});

test('LG-11: LECTURE_EST_MAX_SEC equals the post-TTS hard cap (370 s)', () => {
  assert.equal(LECTURE_MAX_SEC_HARD, 370);
  assert.equal(LECTURE_EST_MAX_SEC, 370);
});

test('LG-11: items cut for length are recorded in droppedIds and are NOT excluded the next day', async () => {
  const uid = uidFor('dropped');
  const date = '2026-11-25';
  const nextDate = '2026-11-26';
  const inputs = [...twoInputs(), { id: 'm3', myPhrase: 'She like it', naturalPhrase: 'She likes it', createdAt: '2026-11-25T00:02:00.000Z' }];
  try {
    startLectureJob(ai, uid, date, inputs, [], {
      // the script keeps m1 and m2: m3 was cut by the length budget
      generateScriptFn: async () => ({ title: 't', items: twoScriptItems(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
    });
    const ready = await waitForJobSettled(uid, date);
    assert.equal(ready?.status, 'ready');
    assert.deepEqual(ready?.newMistakeIds, ['m1', 'm2']);
    assert.deepEqual(ready?.inputNewIds, ['m1', 'm2', 'm3']);
    assert.deepEqual(ready?.droppedIds, ['m3']);

    // PR-02 filter: taught ids are excluded the next day, the dropped one is not
    const prev = previousLectureInputNewIds(uid, nextDate);
    assert.deepEqual([...prev].sort(), ['m1', 'm2']);

    let candidates: string[] = [];
    buildFeedToday(ai, stFor(uid, [...inputs, { id: 'm4', myPhrase: 'new one', naturalPhrase: 'a new one', createdAt: '2026-11-25T12:00:00.000Z' }]), 'https://example.test', {
      date: nextDate,
      now: Date.parse(`${nextDate}T01:00:00.000Z`),
      genRemote: null,
      startJob: ((_a: any, _u: string, d: string, n: LectureMistakeInput[]) => {
        candidates = n.map((m) => m.id);
        return { ...ready!, date: d, status: 'generating' };
      }) as any,
    });
    assert.deepEqual(candidates, ['m3', 'm4'], 'm3 (dropped) is a candidate again; m1/m2 (taught) are not');
  } finally {
    cleanup(uid);
  }
});

test('LG-11: an id that is both dropped and taught (stale droppedIds) stays excluded', () => {
  const uid = uidFor('dropped_taught');
  const dir = path.join(DATA_DIR, 'lectures', uid);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const nowIso = '2026-11-25T01:00:00.000Z';
    fs.writeFileSync(path.join(dir, '2026-11-25.json'), JSON.stringify({
      uid, date: '2026-11-25', status: 'ready', newMistakeIds: ['a', 'b'], reviewMistakeIds: [], inputNewIds: ['a', 'b', 'c'],
      droppedIds: ['b', 'c'], ttsEngine: 'gemini', createdAt: nowIso, updatedAt: nowIso,
    }));
    assert.deepEqual([...previousLectureInputNewIds(uid, '2026-11-26')].sort(), ['a', 'b']);
  } finally {
    cleanup(uid);
  }
});

test('LG-13: playback recovery (ignoreCooldown false) waits out the failure cooldown, an explicit rebuild (true) does not', () => {
  const uid = uidFor('rebuild_cd');
  const date = '2026-11-25';
  const dir = path.join(DATA_DIR, 'lectures', uid);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  try {
    fs.writeFileSync(path.join(dir, `${date}.gen.json`), JSON.stringify({ genCount: 1, cooldownUntil: new Date(now + 3 * 3600_000).toISOString(), cooldownCode: 'AUTH' }));
    const payload = {
      script: twoScriptItems(), title: 't', coachNote: '첫 문장. 둘째 문장.', newMistakeIds: ['m1', 'm2'], reviewMistakeIds: [],
      inputNewIds: ['m1', 'm2'], inputReviewIds: [], ttsEngine: 'gemini', createdAt: new Date(now - 3600_000).toISOString(), itemCount: 2,
    };
    const blocked = startLectureAudioRebuild(ai, uid, date, payload, { ignoreCooldown: false, synthesizeFn: async () => silentPcm(), encodeFn: wavEncode });
    assert.equal(blocked.error, LECTURE_GEN_SKIPPED);
    assert.ok(blocked.audioRetryAfter && Date.parse(blocked.audioRetryAfter) > now);
    assert.equal(lectureRebuildInFlight(uid, date), undefined);
    const forced = startLectureAudioRebuild(ai, uid, date, payload, { ignoreCooldown: true, synthesizeFn: async () => silentPcm(), encodeFn: wavEncode });
    assert.notEqual(forced.error, LECTURE_GEN_SKIPPED);
    assert.equal(forced.audioStatus, 'rebuilding');
  } finally {
    cleanup(uid);
  }
});

test('LG-13 wiring: the rebuild route and the client send ignoreCooldown only when asked', () => {
  const server = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  assert.match(server, /ignoreCooldown: req\.body\?\.ignoreCooldown === true/);
  const client = fs.readFileSync(new URL('../src/services/lecture/lectureService.ts', import.meta.url), 'utf8');
  assert.match(client, /if \(opts\.ignoreCooldown\) body\.ignoreCooldown = true;/);
  assert.match(client, /rebuildLectureAudio\(lecture, \{ ignoreCooldown: opts\.ignoreCooldown === true \}\)/);
});
