import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PROMPT_PLACEHOLDERS } from '../src/data/promptCustomizer.ts';
import {
  DEFAULT_GOALS,
  OPIC_PROMPT_VERBATIM,
  PHILLY_PROMPT_VERBATIM,
  TRAVEL_PROMPT_VERBATIM,
  BLUEY_PROMPT_VERBATIM,
} from '../src/data/defaultGoals.ts';
import {
  buildCallKickoffPrompt,
  buildTodayLessonSystemPrompt,
  DEFAULT_CALL_KICKOFF_PROMPT,
  slimTutorPromptForCall,
  stripTopicChoiceForCall,
} from '../src/data/lessonPromptBuilder.ts';
import { GeminiLiveProvider, CALL_KICKOFF_PROMPT } from '../src/services/providers/geminiLiveProvider.ts';
import { auth } from '../src/services/firebase/config.ts';
import type { GoalData } from '../src/services/firebase/db.ts';

// 11/30 call: travel lesson 2 tutor asked "What is today's topic?", then answered in Spanish and Korean.
const ph = DEFAULT_PROMPT_PLACEHOLDERS;
const goal = (id: string) => DEFAULT_GOALS.find((g) => g.id === id)!;
const ENGLISH_HEADER = /^RESPOND IN ENGLISH\. YOU MUST RESPOND UNMISTAKABLY IN ENGLISH\.\n/;

test('travel lesson 2 call prompt: no scene picking, today lesson named', () => {
  const p = buildTodayLessonSystemPrompt(goal('travel'), 2, ph, []);
  assert.doesNotMatch(p, /Surprise me/);
  assert.doesNotMatch(p, /I name one/);
  assert.doesNotMatch(p, /new scene\?/);
  assert.doesNotMatch(p, /Airport\/immigration, car rental/, 'the SCENES list line is dropped too');
  assert.match(p, /renting a car/);
  assert.match(p, /Today's lesson is fixed: Lesson 2: USA: renting a car and a problem with the booking\./);
  assert.match(p, /Never ask the learner what topic or scene to do/);
  // The rest of the travel rules stay.
  assert.match(p, /HOW TO PLAY:/);
  assert.match(p, /Add one unexpected problem/);
  assert.match(p, /3\. One local expression/);
});

test('philly call prompt: no SCENES list, no "Surprise me" / "I will name one" / new scene question, any lesson', () => {
  for (const l of goal('philly').lessons) {
    const p = buildTodayLessonSystemPrompt(goal('philly'), l.index, ph, []);
    assert.doesNotMatch(p, /Surprise me/, `philly ${l.index}`);
    assert.doesNotMatch(p, /I will name one/, `philly ${l.index}`);
    assert.doesNotMatch(p, /new scene\?/, `philly ${l.index}`);
    assert.doesNotMatch(p, /^SCENES/m, `philly ${l.index}`);
    assert.match(p, /HOW TO PLAY:/);
    assert.match(p, /3\. One culture tip/);
    assert.match(p, new RegExp(`Today's lesson line: ${l.index}\\. `));
  }
});

test('every track: English-only block comes first, before [Today\'s lesson]; no Korean-reply allowance; no topic question', () => {
  for (const g of DEFAULT_GOALS) {
    for (const idx of [1, 2, g.lessons.length]) {
      const p = buildTodayLessonSystemPrompt(g, idx, ph, []);
      assert.match(p, ENGLISH_HEADER, `${g.id} ${idx}: first line`);
      const langAt = p.indexOf('RESPOND IN ENGLISH.');
      const lessonAt = p.indexOf("[Today's lesson]");
      assert.ok(langAt === 0 && lessonAt > langAt, `${g.id} ${idx}`);
      const block = p.slice(0, lessonAt);
      assert.ok(block.trim().split('\n').length <= 6, `${g.id}: block stays short`);
      assert.match(block, /Never switch to Korean, Spanish or any other language/);
      assert.match(block, /Okay, here we go/);
      assert.match(block, /You mean 'no, stop'/);
      assert.match(block, /overrides everything below/);
      assert.doesNotMatch(p, /use Korean only/i, g.id);
      assert.doesNotMatch(p, /meaning in Korean/, g.id);
      assert.doesNotMatch(p, /Tell me today's topic/i, g.id);
      assert.doesNotMatch(p, /What is today's topic/i, g.id);
      assert.doesNotMatch(p, /Which scene\?|Which episode\?|USA or Australia\?/, g.id);
      assert.doesNotMatch(p, /Open with a friendly, clear greeting/, g.id);
      assert.match(p, /Today's lesson is fixed: Lesson \d+: /, g.id);
    }
  }
});

test('Bluey call prompt: no "I\'ll type the episode title", word meanings in English; learner may still explain in Korean', () => {
  const p = buildTodayLessonSystemPrompt(goal('bluey'), 3, ph, []);
  assert.doesNotMatch(p, /I'll type the episode title/);
  assert.match(p, /^BEFORE an episode:$/m);
  assert.match(p, /meaning in simple English \+ one example line/);
  assert.match(p, /I repeat it or explain it in Korean/);
  assert.match(p, /Keepy Uppy/);
});

test('accent lesson (travel 9 Australia) keeps the accent rule, English-only, no "use Korean only"', () => {
  const p = buildTodayLessonSystemPrompt(goal('travel'), 9, ph, []);
  assert.match(p, ENGLISH_HEADER);
  assert.match(p, /natural Australian accent/);
  assert.match(p, /Speak English only; explain word meanings and sounds in simple English\./);
  assert.doesNotMatch(p, /use Korean only/i);
  const us = buildTodayLessonSystemPrompt(goal('travel'), 2, ph, []);
  assert.match(us, /Speak English only; explain word meanings in simple English\./);
});

test('buildCallKickoffPrompt names the lesson; null/undefined fall back to the default English kickoff', () => {
  const k = buildCallKickoffPrompt({ index: 2, title: 'USA: renting a car and a problem with the booking' });
  assert.match(k, /Lesson 2: USA: renting a car and a problem with the booking/);
  assert.match(k, /in English/);
  assert.match(k, /Do not ask me what topic or scene to do/);
  assert.match(k, /Do not wait for me to speak first/);
  assert.equal(buildCallKickoffPrompt({ index: 5, title: '  ' }).includes('Lesson 5.'), true);
  for (const none of [null, undefined]) {
    const d = buildCallKickoffPrompt(none);
    assert.equal(d, DEFAULT_CALL_KICKOFF_PROMPT);
    assert.ok(d.length > 0);
    assert.match(d, /in English/);
  }
  assert.equal(CALL_KICKOFF_PROMPT, DEFAULT_CALL_KICKOFF_PROMPT);
});

test('stored verbatim prompts are unchanged: the scene/topic picking lines are only filtered for the call', () => {
  assert.match(OPIC_PROMPT_VERBATIM, /Tell me today's topic/);
  assert.match(PHILLY_PROMPT_VERBATIM, /SCENES \(I will name one, or say "Surprise me"\):/);
  assert.match(PHILLY_PROMPT_VERBATIM, /Ask: "Replay the scene, or new scene\?"/);
  assert.match(TRAVEL_PROMPT_VERBATIM, /SCENES \(I name one, or say "Surprise me"\):/);
  assert.match(TRAVEL_PROMPT_VERBATIM, /Ask: "Replay, or new scene\?"/);
  assert.match(BLUEY_PROMPT_VERBATIM, /I'll type the episode title/);
  assert.match(BLUEY_PROMPT_VERBATIM, /meaning in Korean/);
  for (const g of DEFAULT_GOALS) assert.match(g.tutorPrompt, /HOW THE CURRICULUM WORKS/);
});

test('edges: no SCENES line leaves the prompt as is; empty tutor prompt still gets the English block', () => {
  const plain = ['Rules A.', '- item', '', 'Ask: "Try again, or next question?"'];
  assert.deepEqual(stripTopicChoiceForCall(plain), plain);
  assert.equal(slimTutorPromptForCall('Rules A.\nRules B.', 1), 'Rules A.\nRules B.');
  // A SCENES-like header with other wording is not touched.
  const other = ['SCENES (you choose):', '1. One'];
  assert.deepEqual(stripTopicChoiceForCall(other), other);
  // Header + list removed, the line after the list stays.
  assert.deepEqual(
    stripTopicChoiceForCall(['Top.', 'SCENES (I name one, or say "Surprise me"):', '- a, b', '1. c', '', 'Next.']),
    ['Top.', '', 'Next.']
  );

  const empty: GoalData = { ...goal('travel'), tutorPrompt: '' };
  const p = buildTodayLessonSystemPrompt(empty, 2, ph, []);
  assert.match(p, ENGLISH_HEADER);
  assert.match(p, /\[Today's lesson\]/);
  const unknown = buildTodayLessonSystemPrompt(goal('opic'), 99, ph, []);
  assert.match(unknown, /Today's lesson is fixed: Lesson 99: Lesson 99\./);
});

// ---------- kickoff sent by GeminiLiveProvider (fake socket, no network) ----------

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  public url: string;
  public readyState = FakeWebSocket.CONNECTING;
  public sent: string[] = [];
  public onopen: ((ev: any) => void) | null = null;
  public onmessage: ((ev: { data: any }) => void) | null = null;
  public onerror: ((ev: any) => void) | null = null;
  public onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === FakeWebSocket.CONNECTING) {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.({});
      }
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  emitMessage(data: any): void {
    this.onmessage?.({ data });
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '', wasClean: true });
  }
}

function withFakeBrowserEnv(run: () => Promise<void>): Promise<void> {
  const g = globalThis as any;
  const orig = { WebSocket: g.WebSocket, fetch: g.fetch, window: g.window, location: g.location, btoa: g.btoa, atob: g.atob };
  const origCurrentUser = Object.getOwnPropertyDescriptor(auth, 'currentUser');
  FakeWebSocket.instances = [];
  g.WebSocket = FakeWebSocket;
  g.window = g;
  g.location = { protocol: 'https:', host: 'localhost:3000' };
  g.btoa = (s: string) => Buffer.from(s, 'binary').toString('base64');
  g.atob = (s: string) => Buffer.from(s, 'base64').toString('binary');
  g.fetch = async () => new Response(JSON.stringify({ ok: true, token: 'ephemeral-test-token' }), { status: 200 });
  Object.defineProperty(auth, 'currentUser', { configurable: true, value: { getIdToken: async () => 'fake-id-token' } });
  return run().finally(() => {
    Object.assign(g, orig);
    if (origCurrentUser) Object.defineProperty(auth, 'currentUser', origCurrentUser);
    else delete (auth as any).currentUser;
  });
}

async function kickoffTextsFor(kickoffPrompt?: string): Promise<string[]> {
  const provider = new GeminiLiveProvider();
  const connecting = provider.connect({
    sessionId: `sess-kickoff-${kickoffPrompt ? 'lesson' : 'default'}`,
    systemPrompt: 'System prompt',
    onAudioData: () => {},
    onTranscript: () => {},
    onStatusChange: () => {},
    onMicWarning: () => {},
    skipMic: true,
    ...(kickoffPrompt ? { kickoffPrompt } : {}),
  });
  await waitFor(() => FakeWebSocket.instances.length === 1 && FakeWebSocket.instances[0].sent.length >= 1);
  const ws = FakeWebSocket.instances[0];
  ws.emitMessage(JSON.stringify({ setupComplete: {} }));
  await connecting;
  await waitFor(() => ws.sent.length >= 2);
  const texts = ws.sent
    .slice(1)
    .map((s) => JSON.parse(s).realtimeInput?.text)
    .filter((t): t is string => typeof t === 'string');
  await provider.disconnect(false);
  return texts;
}

test('GeminiLiveProvider sends options.kickoffPrompt as the first turn, CALL_KICKOFF_PROMPT without it', async () => {
  const lessonKickoff = buildCallKickoffPrompt({ index: 2, title: 'USA: renting a car and a problem with the booking' });
  await withFakeBrowserEnv(async () => {
    assert.deepEqual(await kickoffTextsFor(lessonKickoff), [lessonKickoff]);
  });
  await withFakeBrowserEnv(async () => {
    assert.deepEqual(await kickoffTextsFor(), [CALL_KICKOFF_PROMPT]);
  });
});
