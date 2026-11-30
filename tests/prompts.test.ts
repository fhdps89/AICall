import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hydrateTutorPrompt, DEFAULT_PROMPT_PLACEHOLDERS } from '../src/data/promptCustomizer.ts';
import { DEFAULT_GOALS } from '../src/data/defaultGoals.ts';
import { buildTodayLessonSystemPrompt, slimTutorPromptForCall } from '../src/data/lessonPromptBuilder.ts';

const ph = { ...DEFAULT_PROMPT_PLACEHOLDERS, opicWeakPoints: 'OPIC-WEAK', phillyWeakPoints: 'PHILLY-WEAK', travelWeakPoints: 'TRAVEL-WEAK' };
const goal = (id: string) => DEFAULT_GOALS.find((g) => g.id === id)!;

test('each track gets its own weak points', () => {
  assert.match(hydrateTutorPrompt(goal('opic').tutorPrompt, ph, 'opic'), /OPIC-WEAK/);
  const philly = hydrateTutorPrompt(goal('philly').tutorPrompt, ph, 'philly');
  assert.match(philly, /PHILLY-WEAK/);
  const travel = hydrateTutorPrompt(goal('travel').tutorPrompt, ph, 'travel');
  assert.match(travel, /TRAVEL-WEAK/);
  assert.doesNotMatch(travel, /PHILLY-WEAK/);
});

test('lesson prompt lists at most 3 review mistakes', () => {
  const m = (i: number) => ({ myPhrase: `wrong ${i}`, naturalPhrase: `right ${i}`, reason: 'r' });
  const p = buildTodayLessonSystemPrompt(goal('opic'), 1, ph, [m(1), m(2), m(3), m(4)]);
  assert.match(p, /wrong 3/);
  assert.doesNotMatch(p, /wrong 4/);
});

test('lesson prompt wrapper is short English (re-billed every Live turn) for every default goal', () => {
  for (const g of DEFAULT_GOALS) {
    const p = buildTodayLessonSystemPrompt(g, 1, ph, []);
    // PR-11 (PG-07): the call gets the slimmed tutor prompt, not the stored chat prompt.
    const hydrated = slimTutorPromptForCall(hydrateTutorPrompt(g.tutorPrompt, ph, g.id), 1);
    const wrapper = p.replace(hydrated, '');
    // Was ~1,550 chars with ~710 Hangul chars of fixed rules; now English only (goal/lesson titles excluded).
    const rules = wrapper.replace(g.title, '').replace(g.why, '');
    // PR-12 (PG-08): the Bluey lesson notes (episode theme, practice lines) and its accent rule are part of the wrapper.
    // 11/30 topic/language lock: + the English-only block on top (~630 chars) and the fixed-lesson rule.
    const limit = g.id === 'bluey' ? 3100 : 2500;
    assert.ok(wrapper.length <= limit, `wrapper too long for ${g.id}: ${wrapper.length}`);
    assert.doesNotMatch(rules.replace(/Lesson \d+: .*/g, ''), /[\uac00-\ud7a3]/, `Hangul left in fixed rules for ${g.id}`);
  }
});

test('lesson prompt wrapper preserves key call rules and commands', () => {
  const p = buildTodayLessonSystemPrompt(goal('opic'), 1, ph, []);
  for (const re of [
    /Tell me more/,
    /That's it for today/,
    /Model answer/,
    /Slow/,
    /Next lesson/,
    /PROGRESS/,
    /70%/,
    /Done/,
    /Feedback/,
    /Pause/,
    /Australian/,
  ]) {
    assert.match(p, re, `expected lesson prompt to match ${re}`);
  }
});

test('lesson prompt keeps spoken/friendly style and formats review mistakes in English', () => {
  const p = buildTodayLessonSystemPrompt(goal('opic'), 1, ph, [
    { myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', reason: 'past tense' },
  ]);
  assert.match(p, /spoken, concise, friendly/);
  assert.match(p, /Review mistakes \(wrong -> correct\)\. Naturally create chances/);
  assert.match(p, /1\. "I go yesterday" -> "I went yesterday"$/m);
  assert.doesNotMatch(p, /past tense/, 'the review reason is not sent to the call');
  const empty = buildTodayLessonSystemPrompt(goal('opic'), 1, ph, []);
  assert.match(empty, /Review mistakes: none yet\. Focus on the new lesson\./);
});

// PR-11 (PG-07): the call prompt drops the chat-only parts of the stored tutor prompt.
test('PG-07 call prompt: no HOW THE CURRICULUM WORKS, no "Reply now only" line, nothing below the ---- line, only today line of the list', () => {
  for (const g of DEFAULT_GOALS) {
    const hydrated = hydrateTutorPrompt(g.tutorPrompt, ph, g.id);
    assert.match(hydrated, /HOW THE CURRICULUM WORKS/, `${g.id}: the stored prompt is unchanged`);
    const p = buildTodayLessonSystemPrompt(g, 1, ph, []);
    assert.doesNotMatch(p, /HOW THE CURRICULUM WORKS/, g.id);
    assert.doesNotMatch(p, /Reply now only: "/, g.id);
    assert.doesNotMatch(p, /^-{4,}\s*$/m, g.id);
    assert.doesNotMatch(p, /Google Keep list/, g.id);
    assert.ok(p.length < hydrated.length + 1800, `${g.id}: ${p.length} vs stored ${hydrated.length}`);
  }
});

test('PG-07 call prompt: lesson N keeps only line N of the curriculum list; the rules above the list stay', () => {
  const opic = goal('opic');
  const p7 = buildTodayLessonSystemPrompt(opic, 7, ph, []);
  assert.match(p7, /Today's lesson line: 7\. Domestic travel/);
  assert.doesNotMatch(p7, /Role-play A/);
  assert.doesNotMatch(p7, /Full mock exam/);
  assert.doesNotMatch(p7, /Self-introduction \(my job/);
  assert.match(p7, /WHILE I ANSWER/);
  assert.match(p7, /AFTER "Done"/);
  const travel = buildTodayLessonSystemPrompt(goal('travel'), 9, ph, []);
  assert.match(travel, /Today's lesson line: 9\. Australia: cafe ordering/);
  assert.doesNotMatch(travel, /Airbnb host/);
});

test('PG-07 call prompt: slimming is much shorter than the stored prompt for every default goal', () => {
  for (const g of DEFAULT_GOALS) {
    const hydrated = hydrateTutorPrompt(g.tutorPrompt, ph, g.id);
    const slim = slimTutorPromptForCall(hydrated, 1);
    assert.ok(slim.length < hydrated.length, g.id);
  }
  const opic = hydrateTutorPrompt(goal('opic').tutorPrompt, ph, 'opic');
  assert.ok(slimTutorPromptForCall(opic, 1).length < opic.length * 0.75);
});

test('PG-07 slimTutorPromptForCall: prompts without the ---- line or with a lesson beyond the list degrade safely', () => {
  const noSep = 'Rules A.\nHOW THE CURRICULUM WORKS:\n- x\nReply now only: "Saved."';
  assert.equal(slimTutorPromptForCall(noSep, 3), 'Rules A.');
  const plain = 'Rules A.\nRules B.';
  assert.equal(slimTutorPromptForCall(plain, 1), 'Rules A.\nRules B.');
  const beyond = 'Rules.\nReply now only: "Ready."\n\n----\n\nCURRICULUM:\n1. One\n2. Two\nHOW THE CURRICULUM WORKS:\n- y';
  assert.equal(slimTutorPromptForCall(beyond, 9), 'Rules.');
  assert.equal(slimTutorPromptForCall(beyond, 2), "Rules.\n\nToday's lesson line: 2. Two");
});
