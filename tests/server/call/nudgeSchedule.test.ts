import { describe, expect, it } from 'vitest';
import { kstDate } from '../../../server/lib/kstDate.js';
import {
  buildNudgeText,
  buildWrapUpText,
  LECTURE_DATE_PREFIX,
  lectureAge,
  NudgeSchedule,
  NudgeTextError,
} from '../../../server/modules/call/nudgeSchedule.js';
import { createTestEnv } from '../../helpers/createTestEnv.js';
import { injectedTexts, seedCallReadyAccount, seedLecture, seedMistake, seedUsage, startLiveCall } from '../../helpers/callFixtures.js';
import { containsHangul } from '../../../server/modules/call/instructionBuilder.js';

const NOW = '2026-12-03T01:00:00.000Z'; // KST 10:00

describe('NudgeSchedule (경과 2:00·4:30·7:00)', () => {
  it('injects targets 1, 2, 3 at 120, 270, 420 seconds and nothing at 1:59', () => {
    const schedule = new NudgeSchedule(3);
    expect(schedule.takeDue(0)).toEqual([]);
    expect(schedule.takeDue(119)).toEqual([]);
    expect(schedule.takeDue(119.999)).toEqual([]);
    expect(schedule.takeDue(120)).toEqual([0]);
    expect(schedule.takeDue(120.5)).toEqual([]);
    expect(schedule.takeDue(269)).toEqual([]);
    expect(schedule.takeDue(270)).toEqual([1]);
    expect(schedule.takeDue(419)).toEqual([]);
    expect(schedule.takeDue(420)).toEqual([2]);
    expect(schedule.takeDue(10_000)).toEqual([]);
  });

  it('hands out every overdue target at once when frames were sparse', () => {
    const schedule = new NudgeSchedule(3);
    expect(schedule.takeDue(500)).toEqual([0, 1, 2]);
  });

  it('only schedules as many nudges as there are targets (0 targets → none)', () => {
    expect(new NudgeSchedule(0).takeDue(1_000)).toEqual([]);
    expect(new NudgeSchedule(2).takeDue(1_000)).toEqual([0, 1]);
  });
});

describe('nudge text', () => {
  const target = { mistake_id: 'm1', category: 'grammar' as const, lecture_date: '2026-12-03', natural_phrase: "I'd like to check in" };

  it('uses the fixed English date prefix by lecture age', () => {
    expect(lectureAge('2026-12-03', '2026-12-03')).toBe('today');
    expect(lectureAge('2026-12-02', '2026-12-03')).toBe('yesterday');
    expect(lectureAge('2026-11-30', '2026-12-03')).toBe('older');
    expect(lectureAge(null, '2026-12-03')).toBe('older');
    expect(lectureAge('2026-12-31', '2027-01-01')).toBe('yesterday');

    expect(buildNudgeText(0, target, '2026-12-03')).toContain("from this morning's lecture");
    expect(buildNudgeText(0, { ...target, lecture_date: '2026-12-02' }, '2026-12-03')).toContain("yesterday's lecture");
    expect(buildNudgeText(0, { ...target, lecture_date: '2026-11-20' }, '2026-12-03')).toContain('a recent lecture');
    expect(Object.values(LECTURE_DATE_PREFIX)).toEqual(["from this morning's lecture", "yesterday's lecture", 'a recent lecture']);
  });

  it('carries situation and intent only: no natural_phrase, no Korean, refers to the goal by number', () => {
    for (const category of ['grammar', 'blocked', 'korean_fallback', 'too_simple'] as const) {
      const text = buildNudgeText(1, { ...target, category }, '2026-12-03');
      expect(text).toContain('retrieval goal 2');
      expect(text).toContain('Situation:');
      expect(text).toContain('Intent:');
      expect(text.toLowerCase()).not.toContain(target.natural_phrase.toLowerCase());
      expect(containsHangul(text)).toBe(false);
    }
    expect(containsHangul(buildWrapUpText())).toBe(false);
  });

  it('refuses to build a nudge that would contain the answer phrase', () => {
    expect(() => buildNudgeText(0, { ...target, natural_phrase: 'the learner' }, '2026-12-03')).toThrow(NudgeTextError);
  });
});

describe('server nudge injection during a call', () => {
  async function setup(targets = 3) {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const today = kstDate(env.clock.now());
    await seedLecture(env, account.uid, today, { delivered_at: new Date(Date.parse(NOW) - 3_600_000) });
    const phrases = ["I'd like to check in", 'Could I get a late checkout', 'Is breakfast included'];
    for (let i = 0; i < targets; i += 1) {
      await seedMistake(env, account.uid, { natural_phrase: phrases[i] as string, last_lecture_date: today });
    }
    return { env, account, phrases };
  }

  it('injects nudges at 2:00, 4:30, 7:00 (none at 1:59) and the text never contains natural_phrase', async () => {
    const { env, account, phrases } = await setup();
    const call = await startLiveCall(env, account);
    const base = injectedTexts(call).length; // 킥오프

    await call.frameAt(119);
    expect(injectedTexts(call)).toHaveLength(base);
    expect(call.runtime.injected).toHaveLength(0);

    await call.frameAt(120);
    expect(injectedTexts(call)).toHaveLength(base + 1);
    await call.frameAt(269);
    expect(injectedTexts(call)).toHaveLength(base + 1);
    await call.frameAt(270);
    expect(injectedTexts(call)).toHaveLength(base + 2);
    await call.frameAt(419);
    expect(injectedTexts(call)).toHaveLength(base + 2);
    await call.frameAt(420);
    expect(injectedTexts(call)).toHaveLength(base + 3);

    const nudges = injectedTexts(call).slice(base);
    nudges.forEach((text, i) => {
      expect(text).toContain(`retrieval goal ${i + 1}`);
      expect(text).toContain("from this morning's lecture");
      for (const phrase of phrases) expect(text.toLowerCase()).not.toContain(phrase.toLowerCase());
    });
    expect(call.runtime.injected.map((turn) => [turn.kind, turn.offset_ms])).toEqual([
      ['nudge', 120_000],
      ['nudge', 270_000],
      ['nudge', 420_000],
    ]);
    // 순서는 통화 문서의 retrieval_targets(=지시서 목표 번호)와 같다.
    expect(call.runtime.injected.map((turn) => turn.mistake_id)).toEqual(
      (await env.store.get(`accounts/${account.uid}/calls/${call.callId}`))?.retrieval_targets,
    );
  });

  it('with 0 retrieval targets the call runs with no nudges at all', async () => {
    const { env, account } = await setup(0);
    const call = await startLiveCall(env, account);
    const base = injectedTexts(call).length;
    for (const sec of [120, 270, 420, 500]) await call.frameAt(sec);
    expect(injectedTexts(call)).toHaveLength(base);
    expect(call.runtime.injected).toEqual([]);
    expect(call.engine.sockets[0]?.instruction_text).toContain('RETRIEVAL GOALS: none for this call');
  });

  it('a nudge that falls due while the engine is reconnecting is injected right after it resumes', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { env, account } = await setup(1);
    // 연결 1: 통화, 연결 2: 재연결 실패(백오프에서 붙잡는다), 연결 3: 재연결 성공.
    env.queueLiveScripts({ connections: [{}, { fail: true }, {}], coreOptions: { backoff: () => held } });
    const call = await startLiveCall(env, account);
    // 첫 턴(인사)이 끝나야 재개 핸들이 생긴다.
    await call.engine.playTurn({ prompt_token_count: 1_000_000 });
    await call.runtime.settled();
    const base = injectedTexts(call).length;

    const dropping = call.engine.dropConnection(); // 재연결이 백오프에서 멈춰 있다
    await call.frameAt(120);
    expect(injectedTexts(call)).toHaveLength(base);
    expect(call.runtime.injected).toHaveLength(0);

    release();
    await dropping;
    await call.runtime.settled();
    expect(call.channel.events).toContainEqual({ type: 'resumed' });
    expect(call.runtime.injected).toHaveLength(1);
    expect(call.engine.sockets.at(-1)?.texts).toHaveLength(1);
    expect(call.engine.sockets.at(-1)?.texts[0]).toContain('retrieval goal 1');
  });

  it('drops a retrieval nudge that becomes due after the wrap-up nudge', async () => {
    const { env } = await setup(0);
    const real = await seedCallReadyAccount(env, { kind: 'real' });
    const today = kstDate(env.clock.now());
    await seedLecture(env, real.uid, today, { delivered_at: new Date(Date.parse(NOW) - 3_600_000) });
    await seedMistake(env, real.uid, { natural_phrase: "I'd like to check in", last_lecture_date: today });
    await seedUsage(env, real.uid, today, { used: 540, kind: 'real' });
    const call = await startLiveCall(env, real);
    expect(call.runtime.injected.map((turn) => turn.kind)).toEqual(['wrap_up']);
    await call.frameAt(120);
    expect(call.runtime.injected.map((turn) => turn.kind)).toEqual(['wrap_up']);
  });
});
