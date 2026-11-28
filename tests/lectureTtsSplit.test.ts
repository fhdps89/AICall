import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  readLectureState,
  startLectureJob,
  type LecturePcm,
  type LectureScriptItem,
  type LectureState,
} from '../server/lecture.ts';
import {
  TTS_SEGMENT_MAX_CHARS,
  buildLectureSpeechPlan,
  splitSpeechText,
} from '../server/lectureMaterial.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';

const ai = {} as GoogleGenAI;

const wavEncode: LectureEncodeFn = async (pcm, rate) => ({
  ext: 'wav',
  mime: 'audio/wav',
  buffer: wavFromPcm(pcm, rate),
});

function longItem(): LectureScriptItem {
  const sentence = '이 표현은 과거의 일을 말할 때 동사를 과거형으로 바꿔서 써야 자연스러워요.';
  return {
    mistakeId: 'm1',
    kind: 'review',
    myPhrase: 'I go to the park yesterday',
    naturalPhrase: 'I went to the park yesterday',
    explanation: Array.from({ length: 10 }, () => sentence).join(' '),
    similarExample: 'I watched a movie last night, and it was really fun to see it with my friends.',
    extraExamples: ['She visited her grandmother last weekend.', 'We finished the report before the meeting.'],
    dialogue: [
      { speaker: 'Coach', line: 'What did you do yesterday?' },
      { speaker: 'Partner', line: 'I went to the park yesterday.' },
      { speaker: 'Coach', line: 'Did you go with someone?' },
      { speaker: 'Partner', line: 'Yes, I went there with my sister.' },
    ],
    meaningKo: '나는 어제 공원에 갔다',
    answerEnglish: 'I went to the park yesterday',
  };
}

function linesOf(s: string): string[] {
  return s.split('\n').map((l) => l.trim()).filter(Boolean);
}

test('splitSpeechText leaves text within the limit untouched', () => {
  const t = 'Coach: 안녕하세요.\nPartner: Hello.';
  assert.deepEqual(splitSpeechText(t), [t]);
  assert.deepEqual(splitSpeechText(t, t.length), [t]);
});

test('splitSpeechText cuts a long multi-line segment at line boundaries, keeps every line and prefix', () => {
  const lines = Array.from({ length: 30 }, (_, i) =>
    `${i % 2 ? 'Partner' : 'Coach'}: ${'가나다라마바사 '.repeat(8).trim()} ${i}.`
  );
  const text = lines.join('\n');
  assert.ok(text.length > TTS_SEGMENT_MAX_CHARS * 2);
  const chunks = splitSpeechText(text);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    assert.ok(c.length <= TTS_SEGMENT_MAX_CHARS, `chunk ${c.length} > max`);
    for (const l of linesOf(c)) assert.match(l, /^(Coach|Partner): /);
  }
  assert.deepEqual(chunks.flatMap(linesOf), lines);
});

test('splitSpeechText cuts one over-long line at sentence ends and re-adds the speaker prefix', () => {
  const sentence = '이 표현은 과거의 일을 말할 때 과거형을 써요.';
  const text = `Coach: ${Array.from({ length: 40 }, () => sentence).join(' ')}`;
  const chunks = splitSpeechText(text, 300);
  assert.ok(chunks.length >= 4);
  for (const c of chunks) {
    assert.ok(c.length <= 300);
    assert.ok(c.startsWith('Coach: '));
    assert.ok(c.endsWith('써요.'), 'cut at a sentence end');
  }
  const rebuilt = chunks.map((c) => c.replace(/^Coach: /, '')).join(' ');
  assert.equal(rebuilt.replace(/\s+/g, ' '), text.replace(/^Coach: /, '').replace(/\s+/g, ' '));
});

test('splitSpeechText hard-cuts a line with no sentence end at spaces and never exceeds the limit', () => {
  const text = `Partner: ${Array.from({ length: 200 }, () => 'word').join(' ')}`;
  const chunks = splitSpeechText(text, 120);
  for (const c of chunks) assert.ok(c.length <= 120 && c.startsWith('Partner: '));
  assert.equal(chunks.map((c) => c.replace('Partner: ', '')).join(' ').split(' ').length, 200);
  const noSpace = `Coach: ${'x'.repeat(500)}`;
  for (const c of splitSpeechText(noSpace, 100)) assert.ok(c.length <= 100);
});

test('a lecture whose body segment is over the limit is synthesized in chunks (regression for 2026-11-29 STEP_TIMEOUT)', async () => {
  const uid = `test_ttssplit_${process.pid}`;
  const date = '2026-11-29';
  const items = [longItem()];
  const title = '오늘의 표현 연습';
  const coachNote = '잘 하셨어요. 꾸준히 연습해 보세요.';
  const plan = buildLectureSpeechPlan(title, items, coachNote, date);
  const body = plan.find((s) => s.kind === 'speech' && s.role === 'body');
  assert.ok(body && body.kind === 'speech');
  assert.ok(body.text.length > TTS_SEGMENT_MAX_CHARS, `body ${body.text.length} must exceed max`);

  const calls: { text: string; two: boolean }[] = [];
  const origLog = console.log;
  const splitLogs: string[] = [];
  console.log = (...a: unknown[]) => {
    const line = a.map(String).join(' ');
    if (line.startsWith('[Lecture] TTS segment split: ')) splitLogs.push(line);
  };
  try {
    startLectureJob(
      ai,
      uid,
      date,
      [],
      [{ id: 'm1', myPhrase: 'I go to the park yesterday', naturalPhrase: 'I went to the park yesterday' }],
      {
        generateScriptFn: async () => ({ title, items, coachNote }),
        // A real 1.4k-char body never finishes within the step timeout; chunks do.
        synthesizeFn: async (_ai, _engine, text, two): Promise<LecturePcm> => {
          calls.push({ text, two });
          if (text.length > TTS_SEGMENT_MAX_CHARS) throw Object.assign(new Error('step timeout'), { name: 'TimeoutError' });
          return { data: Buffer.alloc(24000 * 2), rate: 24000 };
        },
        encodeFn: wavEncode,
      }
    );
    const deadline = Date.now() + 5000;
    let st: LectureState | null = null;
    while (Date.now() < deadline) {
      st = readLectureState(uid, date);
      if (st && st.status !== 'generating') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(st);
    assert.equal(st.status, 'ready', JSON.stringify(st.audioError));
    assert.notEqual(st.audioError?.stage, 'tts', `TTS stage must not fail: ${JSON.stringify(st.audioError)}`);
    assert.ok(calls.length > 4, 'body was split into several calls');
    for (const c of calls) assert.ok(c.text.length <= TTS_SEGMENT_MAX_CHARS);
    const bodyCalls = calls.filter((c) => c.two);
    assert.ok(bodyCalls.length >= 2);
    assert.deepEqual(bodyCalls.flatMap((c) => linesOf(c.text)), linesOf(body.text));
    assert.equal(splitLogs.length, 1);
  } finally {
    console.log = origLog;
    fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
  }
});
