import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_PROMPT_PLACEHOLDERS } from '../src/data/promptCustomizer.ts';
import { DEFAULT_GOALS } from '../src/data/defaultGoals.ts';
import { buildTodayLessonSystemPrompt, callGoalName } from '../src/data/lessonPromptBuilder.ts';
import { formatWrittenAnswer, WRITTEN_ANSWER_PREFIX } from '../src/ui/call/micCheck.ts';
import { GeminiLiveProvider } from '../src/services/providers/geminiLiveProvider.ts';
import type { GoalData } from '../src/services/firebase/db.ts';

// 11/30 QA after PR #89: written "아니야, 스톱" got a Korean-only reply, and the greeting had an Arabic word.
// The call prompt carried app-made Korean (goal why, review reasons) and the written turn had no language cue.
const ph = DEFAULT_PROMPT_PLACEHOLDERS;
const goal = (id: string) => DEFAULT_GOALS.find((g) => g.id === id)!;
const HANGUL = /[ㄱ-ㆎ가-힣]/;
const FIRST_LINE = 'RESPOND IN ENGLISH. YOU MUST RESPOND UNMISTAKABLY IN ENGLISH.';

// The English block as shipped in PR #89 (main 3f7d881); the new block may not be longer.
const PR89_ENGLISH_ONLY_BLOCK = `[Language: English only - overrides everything below]
- Speak only English the whole call (every reply, greeting, filler). Never switch to Korean, Spanish or any other language, not even one sentence.
- If the learner speaks Korean or something that sounds like another language, understand it but answer in English; restate Korean in simple English (e.g. "You mean 'no, stop' - okay, let's stop.") and go on.
- Treat short or unclear speech (e.g. "Okay, here we go") as English and reply in English.
- Explain word meanings in simple English, even if the tutor prompt says "in Korean". The learner may use Korean; you never do.`;

const MISTAKES = [
  { myPhrase: 'I go to Japan last year', naturalPhrase: 'I went to Japan last year', reason: '과거 시제를 써야 자연스럽습니다.' },
  { myPhrase: 'It was very fun', naturalPhrase: 'It was a lot of fun', reason: '원어민은 a lot of fun을 더 자주 씁니다.' },
];

const englishBlock = (p: string) => p.slice(0, p.indexOf("\n\n[Today's lesson]"));

test('every track: the call prompt starts with the Live API language line', () => {
  for (const g of DEFAULT_GOALS) {
    for (const idx of [1, 8, g.lessons.length]) {
      const p = buildTodayLessonSystemPrompt(g, idx, ph, MISTAKES);
      assert.equal(p.split('\n')[0], FIRST_LINE, `${g.id} ${idx}`);
      const block = englishBlock(p);
      assert.match(block, /Korean in these instructions \(learner notes, topics, weak points\) is reference only; say it in English\./);
      assert.match(block, /overrides everything below/);
    }
  }
});

test('English block is not longer than the PR #89 block', () => {
  const block = englishBlock(buildTodayLessonSystemPrompt(goal('opic'), 8, ph, []));
  assert.ok(block.length <= PR89_ENGLISH_ONLY_BLOCK.length, `${block.length} > ${PR89_ENGLISH_ONLY_BLOCK.length}`);
  assert.ok(block.length <= 640);
});

test('OPIc lesson 8 with Korean review reasons: no Hangul outside the learner survey topics', () => {
  const p = buildTodayLessonSystemPrompt(goal('opic'), 8, ph, MISTAKES);
  const hangulLines = p.split('\n').filter((l) => HANGUL.test(l));
  assert.ok(hangulLines.length > 0 && hangulLines.every((l) => l.includes(ph.surveyTopics)), hangulLines.join('\n'));
  assert.ok(!p.includes(goal('opic').why));
  for (const m of MISTAKES) {
    assert.ok(!p.includes(m.reason), m.reason);
    assert.ok(p.includes(`"${m.myPhrase}" -> "${m.naturalPhrase}"`));
  }
  assert.match(p, /^Goal: OPIc speaking \(target AL\)$/m);
});

test('OPIc lesson 8 prompt is shorter than the main (3f7d881) prompt rebuilt from the same parts', () => {
  const g = goal('opic');
  const p = buildTodayLessonSystemPrompt(g, 8, ph, MISTAKES);
  // Put back what main sent: the PR #89 block, `Goal: title (why)` and ` (reason)` after each review mistake.
  let main = p
    .replace(englishBlock(p), PR89_ENGLISH_ONLY_BLOCK)
    .replace(`Goal: ${callGoalName(g)}`, `Goal: ${g.title} (${g.why})`);
  for (const m of MISTAKES) {
    const line = `"${m.myPhrase}" -> "${m.naturalPhrase}"`;
    main = main.replace(line, `${line} (${m.reason})`);
  }
  assert.ok(p.length < main.length, `${p.length} >= ${main.length}`);
  assert.ok(p.length <= 4300, `${p.length}`);
});

test('philly / travel / bluey Goal lines use English names; unknown tracks fall back without Hangul', () => {
  const want: Record<string, string> = {
    philly: 'Business English for Hanwha Philly Shipyard',
    travel: 'Travel English for the USA and Australia',
    bluey: "Listening to Bluey (Australian kids' cartoon)",
  };
  for (const [id, name] of Object.entries(want)) {
    const p = buildTodayLessonSystemPrompt(goal(id), 1, ph, []);
    const goalLine = p.split('\n').find((l) => l.startsWith('Goal: '))!;
    assert.equal(goalLine, `Goal: ${name}`, id);
    assert.doesNotMatch(goalLine, HANGUL, id);
  }
  const custom = (title: string): GoalData => ({ ...goal('opic'), id: 'custom-1', type: undefined as any, title });
  assert.equal(callGoalName(custom('IELTS speaking')), 'IELTS speaking');
  assert.equal(callGoalName(custom('토익 스피킹')), 'English practice');
  assert.equal(callGoalName(custom('  ')), 'English practice');
  assert.match(buildTodayLessonSystemPrompt(custom('토익 스피킹'), 1, ph, []), /^Goal: English practice$/m);
});

test('stored goal data is unchanged (why / title stay Korean in the app)', () => {
  assert.equal(goal('opic').why, 'AL 등급 획득 및 유창한 영작·스피킹 강화');
  assert.equal(goal('philly').why, 'Hanwha Philly Shipyard 현지 엔지니어·관리자 실무 비즈니스');
  assert.equal(goal('travel').why, '가족 및 어린 자녀와 함께하는 미국 및 호주 실전 여행 영어');
  assert.equal(goal('bluey').why, '자녀와 함께 자막 없이 호주 애니메이션 90%+ 청취');
  assert.equal(goal('opic').title, 'OPIc (AL)');
  assert.equal(goal('philly').title, '필리조선소 주재원');
  assert.equal(goal('travel').title, '미국·호주 여행');
  assert.equal(goal('bluey').title, 'Bluey 듣기');
});

test('written answer: the model prompt asks for an English reply; the shown text stays as typed', () => {
  const f = formatWrittenAnswer('아니야, 스톱');
  assert.ok(f);
  assert.equal(f.displayText, '아니야, 스톱');
  assert.match(f.prompt, /reply in English only/);
  assert.equal(f.prompt, `${WRITTEN_ANSWER_PREFIX}아니야, 스톱`);
  assert.doesNotMatch(WRITTEN_ANSWER_PREFIX, HANGUL);
  assert.equal(formatWrittenAnswer(''), null);
  assert.equal(formatWrittenAnswer('   '), null);
});

test('reconnect summary prompt: English note with "Reply in English only", base prompt first, last 10 turns', () => {
  const provider = new GeminiLiveProvider() as any;
  const base = 'BASE SYSTEM PROMPT';
  provider.options = { systemPrompt: base };
  assert.equal(provider.buildConversationSummaryPrompt(), base, 'no turns: base prompt as is');

  provider.transcriptItems = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? 'model' : 'user',
    text: i === 11 ? '아니야, 스톱' : `turn ${i}`,
    timestamp: i,
  }));
  const out: string = provider.buildConversationSummaryPrompt();
  assert.ok(out.startsWith(`${base}\n\n`));
  assert.match(out, /Reply in English only\./);
  assert.doesNotMatch(out, /이전 대화 맥락 복원/);
  assert.doesNotMatch(out, /turn [01]\b/, 'only the last 10 turns');
  assert.match(out, /Tutor: turn 2\n/);
  assert.match(out, /Student: 아니야, 스톱/);
  // Only the learner's own words may be Korean.
  assert.doesNotMatch(out.replace('아니야, 스톱', ''), HANGUL);

  const src = readFileSync(new URL('../src/services/providers/geminiLiveProvider.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /이전 대화 맥락 복원/);
});
