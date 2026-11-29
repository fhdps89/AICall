import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  LECTURE_TTS_ATTEMPT_GROWTH,
  readLectureState,
  startLectureJob,
  synthesizeGemini,
  type LecturePcm,
  type LectureScriptItem,
  type LectureState,
  type LectureSynthOpts,
} from '../server/lecture.ts';
import { buildLectureSpeechPlan, splitSpeechText } from '../server/lectureMaterial.ts';
import { classifyLectureAudioError } from '../server/lectureAudioError.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import type { LectureSegStore, SegWant } from '../server/lectureSegStore.ts';

const ai = {} as GoogleGenAI;
const wavEncode: LectureEncodeFn = async (pcm, rate) => ({
  ext: 'wav',
  mime: 'audio/wav',
  buffer: wavFromPcm(pcm, rate),
});

function item(n: number): LectureScriptItem {
  return {
    mistakeId: `m${n}`,
    kind: 'review',
    myPhrase: `I go to the park yesterday ${n}`,
    naturalPhrase: `I went to the park yesterday ${n}`,
    explanation: `과거의 일은 과거형으로 말해요 ${n}.`,
    similarExample: `I watched a movie last night ${n}.`,
    extraExamples: [],
    dialogue: [
      { speaker: 'Coach', line: `Where did you go ${n}?` },
      { speaker: 'Partner', line: `I went to the park ${n}.` },
    ],
    meaningKo: '나는 어제 공원에 갔다',
    answerEnglish: `I went to the park yesterday ${n}`,
  };
}

function longItem(): LectureScriptItem {
  const sentence = '이 표현은 과거의 일을 말할 때 동사를 과거형으로 바꿔서 써야 자연스러워요.';
  return { ...item(1), explanation: Array.from({ length: 21 }, () => sentence).join(' ') };
}

/** In-memory stand-in for the Firestore segment store (the real one is tested in lectureSegStore.test.ts). */
function memStore() {
  const saved = new Map<string, Buffer>();
  const log = { cancelled: 0, flushed: 0, restored: 0 };
  const key = (date: string, fp: string, w: SegWant) => `${date}|${fp}|${w.segKey}|${w.textHash}`;
  const store: LectureSegStore = {
    async prefetch(date, fp, wants, destDir, fileFor) {
      let n = 0;
      for (const w of wants) {
        const pcm = saved.get(key(date, fp, w));
        if (!pcm) continue;
        const file = path.join(destDir, fileFor(w));
        if (fs.existsSync(file)) continue;
        fs.mkdirSync(destDir, { recursive: true });
        fs.writeFileSync(file, pcm);
        n += 1;
      }
      log.restored += n;
      return n;
    },
    put(date, fp, w, pcm) {
      saved.set(key(date, fp, w), Buffer.from(pcm));
    },
    async flush() {
      log.flushed += 1;
    },
    cancel() {
      log.cancelled += 1;
    },
  };
  return { store, saved, log };
}

async function waitDone(uid: string, date: string, ms = 8000): Promise<LectureState | null> {
  const deadline = Date.now() + ms;
  let st: LectureState | null = null;
  while (Date.now() < deadline) {
    st = readLectureState(uid, date);
    if (st && st.status !== 'generating' && st.audioStatus !== 'rebuilding') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  return st;
}

const pcmSec = (): LecturePcm => ({ data: Buffer.alloc(24000 * 2), rate: 24000 });

test('11/29: one chunk times out once -> retried inside the same job, finished chunks are not billed twice, retry is standard tier', async () => {
  const uid = `test_segresume_1129_${process.pid}`;
  const date = '2026-11-29';
  const items = [longItem()];
  const title = '오늘의 표현 연습';
  const coachNote = '잘 하셨어요. 꾸준히 연습해 보세요.';
  const plan = buildLectureSpeechPlan(title, items, coachNote, date);
  const bodySeg = plan.find((s) => s.kind === 'speech' && s.role === 'body');
  assert.ok(bodySeg && bodySeg.kind === 'speech');
  const chunks = splitSpeechText(bodySeg.text);
  assert.ok(chunks.length >= 3, 'the 1,4xx-char body is split');
  const slow = chunks[1];
  const calls = new Map<string, number>();
  const flexByCall: Array<{ text: string; flex: boolean | undefined }> = [];
  let slowFailed = false;
  startLectureJob(ai, uid, date, [], [{ id: 'm1', myPhrase: 'I go', naturalPhrase: 'I went' }], {
    generateScriptFn: async () => ({ title, items, coachNote }),
    synthesizeFn: async (_a, _e, text, _two, _sig, o?: LectureSynthOpts) => {
      calls.set(text, (calls.get(text) ?? 0) + 1);
      flexByCall.push({ text, flex: o?.flex });
      if (text === slow && !slowFailed) {
        slowFailed = true;
        throw Object.assign(new Error('lecture TTS timed out after 90000ms'), { name: 'TimeoutError' });
      }
      return pcmSec();
    },
    encodeFn: wavEncode,
  });
  try {
    const st = await waitDone(uid, date);
    assert.equal(st?.status, 'ready', 'the slow chunk no longer discards the lecture');
    for (const c of chunks) {
      assert.equal(calls.get(c), c === slow ? 2 : 1, `chunk billed ${calls.get(c)}x`);
    }
    const slowCalls = flexByCall.filter((c) => c.text === slow);
    assert.equal(slowCalls[0].flex, true, 'first try may use flex');
    assert.equal(slowCalls[1].flex, false, 'the retry goes straight to standard');
  } finally {
    fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
  }
});

test('11/26: one segment keeps failing -> the other 13 are saved, a restart loses the disk cache, the retry only synthesizes the failed one', async () => {
  const uid = `test_segresume_1126_${process.pid}`;
  const date = '2026-11-26';
  const items = [1, 2, 3, 4, 5, 6].map(item);
  const title = '오늘의 표현 연습';
  const coachNote = '잘 하셨어요. 꾸준히 연습해 보세요.';
  const plan = buildLectureSpeechPlan(title, items, coachNote, date);
  const speech = plan.flatMap((s) => (s.kind === 'speech' ? [s] : []));
  assert.equal(speech.length, 14);
  const failing = speech[3].text;
  const { store, saved, log } = memStore();
  const calls = new Map<string, number>();
  const flexByCall: Array<boolean | undefined> = [];
  let failMode = true;
  const opts = {
    generateScriptFn: async () => ({ title, items, coachNote }),
    synthesizeFn: async (_a: unknown, _e: unknown, text: string, _two: boolean, _s?: AbortSignal, o?: LectureSynthOpts) => {
      calls.set(text, (calls.get(text) ?? 0) + 1);
      flexByCall.push(o?.flex);
      if (failMode && text === failing) {
        throw Object.assign(new Error('lecture TTS timed out after 90000ms'), { name: 'TimeoutError' });
      }
      return pcmSec();
    },
    encodeFn: wavEncode,
    segStore: store,
  };
  const reviews = [{ id: 'm1', myPhrase: 'I go', naturalPhrase: 'I went' }];
  startLectureJob(ai, uid, date, [], reviews, opts);
  try {
    const failed = await waitDone(uid, date);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.audioError?.code, 'STEP_TIMEOUT');
    assert.equal(failed?.audioError?.segIndex, plan.findIndex((s) => s.kind === 'speech' && s.text === failing));
    assert.equal(failed?.audioProgress?.completed, 13, 'the other 13 segments finished');
    assert.equal(saved.size, 13, 'all 13 finished segments were mirrored to the store');
    assert.ok(log.flushed >= 1, 'uploads are awaited before the failure is reported');
    // server restart: the local cache (.data) is gone
    fs.rmSync(path.join(DATA_DIR, 'lectures', uid, 'segcache'), { recursive: true, force: true });
    failMode = false;
    const before = new Map(calls);
    startLectureJob(ai, uid, date, [], reviews, { ...opts, ignoreCooldown: true });
    const ready = await waitDone(uid, date);
    assert.equal(ready?.status, 'ready');
    assert.equal(log.restored, 13, 'the 13 finished segments came back from the store');
    for (const s of speech) {
      const extra = (calls.get(s.text) ?? 0) - (before.get(s.text) ?? 0);
      assert.equal(extra, s.text === failing ? 1 : 0, `segment re-synthesized ${extra}x after the restart`);
    }
    assert.equal(flexByCall[flexByCall.length - 1], false, 'a rebuild never uses flex');
    assert.ok(log.cancelled >= 1, 'mirroring stops once the lecture is ready');
  } finally {
    fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
  }
});

test('a second failing segment stops the job (no runaway billing)', async () => {
  const uid = `test_segresume_two_${process.pid}`;
  const date = '2026-11-25';
  const items = [1, 2, 3, 4, 5, 6].map(item);
  const title = '오늘의 표현 연습';
  const coachNote = '잘 하셨어요. 꾸준히 연습해 보세요.';
  const plan = buildLectureSpeechPlan(title, items, coachNote, date);
  const speech = plan.flatMap((s) => (s.kind === 'speech' ? [s] : []));
  const failing = new Set([speech[1].text, speech[2].text]);
  let total = 0;
  startLectureJob(ai, uid, date, [], [{ id: 'm1', myPhrase: 'I go', naturalPhrase: 'I went' }], {
    generateScriptFn: async () => ({ title, items, coachNote }),
    synthesizeFn: async (_a, _e, text) => {
      total += 1;
      if (failing.has(text)) throw Object.assign(new Error('lecture TTS timed out after 90000ms'), { name: 'TimeoutError' });
      return pcmSec();
    },
    encodeFn: wavEncode,
  });
  try {
    const st = await waitDone(uid, date);
    assert.equal(st?.status, 'failed');
    assert.ok(total < speech.length + 2, `stopped early (${total} calls for ${speech.length} segments)`);
  } finally {
    fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
  }
});

test('synthesizeGemini: each retry waits longer than the one before (90/150/210 s scaled), without a deadline', async () => {
  assert.deepEqual(
    LECTURE_TTS_ATTEMPT_GROWTH.map((g) => Math.round(90_000 * g)),
    [90_000, 150_000, 210_000]
  );
  const seen: number[] = [];
  const startedAt: number[] = [];
  const fakeAi = {
    models: {
      generateContent: (req: any) =>
        new Promise((_res, rej) => {
          startedAt.push(Date.now());
          req.config.abortSignal.addEventListener('abort', () => {
            seen.push(Date.now() - startedAt[startedAt.length - 1]);
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    synthesizeGemini(fakeAi, 'Coach: hi', false, undefined, {
      attemptTimeoutsMs: [30, 60, 90],
      sleepFn: async () => {},
      flex: false,
    }),
    (err: any) => {
      assert.match(String(err.message), /timed out after 90ms/);
      return true;
    }
  );
  assert.equal(seen.length, 3);
  assert.ok(seen[0] < seen[1] && seen[1] < seen[2], seen.join(','));
});

test('synthesizeGemini: with less than 30 s of the job budget left no call is made and the error is a STEP_TIMEOUT', async () => {
  let calls = 0;
  const fakeAi = {
    models: {
      generateContent: async () => {
        calls += 1;
        return {};
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    synthesizeGemini(fakeAi, 'Coach: hi', false, undefined, {
      deadlineAt: Date.now() + 10_000,
      sleepFn: async () => {},
      flex: false,
    }),
    (err: any) => {
      assert.equal(classifyLectureAudioError(err, { stage: 'tts' }).code, 'STEP_TIMEOUT');
      assert.equal(err.attempts, 0);
      return true;
    }
  );
  assert.equal(calls, 0);
});

test('synthesizeGemini: flex:true with too little job budget skips the Flex side trip (0 calls at all)', async () => {
  const tiers: unknown[] = [];
  const fakeAi = {
    models: {
      generateContent: async (req: any) => {
        tiers.push(req.config?.serviceTier ?? 'standard');
        return {};
      },
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    synthesizeGemini(fakeAi, 'Coach: hi', false, undefined, {
      deadlineAt: Date.now() + 20_000,
      sleepFn: async () => {},
      flex: true,
    })
  );
  assert.deepEqual(tiers, [], 'neither Flex nor standard was called');
});

test('synthesizeGemini: LECTURE_TTS_FLEX=off beats a per-call flex:true', async () => {
  const prev = process.env.LECTURE_TTS_FLEX;
  process.env.LECTURE_TTS_FLEX = 'off';
  const tiers: unknown[] = [];
  const fakeAi = {
    models: {
      generateContent: async (req: any) => {
        tiers.push(req.config?.serviceTier ?? 'standard');
        throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
      },
    },
  } as unknown as GoogleGenAI;
  try {
    await assert.rejects(
      synthesizeGemini(fakeAi, 'Coach: hi', false, undefined, { sleepFn: async () => {}, flex: true })
    );
    assert.deepEqual(tiers, ['standard']);
  } finally {
    if (prev === undefined) delete process.env.LECTURE_TTS_FLEX;
    else process.env.LECTURE_TTS_FLEX = prev;
  }
});

test('synthesizeGemini: maxAttempts 1 (retry pass) makes one standard call with the longest timeout', async () => {
  let calls = 0;
  const seenMs: number[] = [];
  const fakeAi = {
    models: {
      generateContent: (req: any) =>
        new Promise((_res, rej) => {
          calls += 1;
          const t0 = Date.now();
          req.config.abortSignal.addEventListener('abort', () => {
            seenMs.push(Date.now() - t0);
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    },
  } as unknown as GoogleGenAI;
  await assert.rejects(
    synthesizeGemini(fakeAi, 'Coach: hi', false, undefined, {
      attemptTimeoutsMs: [20, 40, 80],
      maxAttempts: 1,
      sleepFn: async () => {},
      flex: false,
    })
  );
  assert.equal(calls, 1);
  assert.ok(seenMs[0] >= 70, `used the last (longest) timeout, took ${seenMs[0]} ms`);
});
