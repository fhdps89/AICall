import { describe, expect, it } from 'vitest';
import { PRICING_RATES } from '../../../server/adapters/models.js';
import {
  createLiveCostTracker,
  liveMeasuredCostUsd,
  parseUsageMetadata,
  promptTokenCountOf,
  sumLiveCostUsd,
} from '../../../server/domain/liveCost.js';

const RATES = PRICING_RATES;
const usage = (prompt: number, out: number, extra: Record<string, unknown> = {}) => ({
  promptTokenCount: prompt,
  responseTokenCount: out,
  totalTokenCount: prompt + out,
  promptTokensDetails: [{ modality: 'AUDIO', tokenCount: prompt }],
  responseTokensDetails: [{ modality: 'AUDIO', tokenCount: out }],
  ...extra,
});

describe('liveMeasuredCostUsd', () => {
  it('prices audio/text in and out per 1M tokens; thoughts share the output text rate', () => {
    const cost = liveMeasuredCostUsd({ inAudio: 1_000_000, inText: 1_000_000, outAudio: 1_000_000, outText: 500_000, thoughts: 500_000 }, RATES);
    expect(cost).toBeCloseTo(RATES.liveInAudioPer1M + RATES.liveInTextPer1M + RATES.liveOutAudioPer1M + RATES.liveOutTextPer1M, 10);
  });
});

describe('parseUsageMetadata / promptTokenCountOf', () => {
  it('puts a prompt without modality details into audio and flags it as unsplit', () => {
    const parsed = parseUsageMetadata({ promptTokenCount: 100, responseTokenCount: 10 });
    expect(parsed).toMatchObject({ inAudio: 100, inText: 0, outAudio: 10, unsplitPromptTokens: 100, turns: 1 });
  });
  it('returns null for payloads without tokens', () => {
    expect(parseUsageMetadata(null)).toBeNull();
    expect(parseUsageMetadata({})).toBeNull();
    expect(parseUsageMetadata([])).toBeNull();
  });
  it('reads promptTokenCount or null when absent', () => {
    expect(promptTokenCountOf({ promptTokenCount: 5 })).toBe(5);
    expect(promptTokenCountOf({ totalTokenCount: 5 })).toBeNull();
    expect(promptTokenCountOf(undefined)).toBeNull();
  });
});

describe('createLiveCostTracker accumulation', () => {
  it('keeps only the last snapshot of one turn and adds committed turns', () => {
    const t = createLiveCostTracker(RATES);
    t.observeUsage(usage(1000, 10));
    t.observeUsage(usage(1000, 30)); // 같은 턴의 갱신본: 덮어쓴다
    t.commitTurn();
    t.observeUsage(usage(1500, 20));
    const { usage: total, cost_usd } = t.finalize();
    expect(total).toMatchObject({ prompt_tokens: 2500, output_tokens: 50, total_tokens: 2500 + 50, peak_prompt: 1500 });
    expect(cost_usd).toBeCloseTo(liveMeasuredCostUsd({ inAudio: 2500, inText: 0, outAudio: 50, outText: 0, thoughts: 0 }, RATES), 12);
  });

  it('does not double count a late same-request snapshot after commit', () => {
    const t = createLiveCostTracker(RATES);
    t.observeUsage(usage(1000, 10));
    t.commitTurn();
    t.observeUsage(usage(1000, 25));
    expect(t.finalize().usage.output_tokens).toBe(25);
  });

  it('counts compressions when the prompt shrinks vs the previous turn, ignoring the first turn after a reconnect', () => {
    const t = createLiveCostTracker(RATES);
    t.recordTurnPrompt(5000);
    t.recordTurnPrompt(9000);
    t.recordTurnPrompt(6000); // 압축
    t.markReconnect();
    t.recordTurnPrompt(1000, { afterReconnect: true }); // 새 소켓 첫 값은 비교 제외
    t.recordTurnPrompt(2000);
    t.recordTurnPrompt(null);
    expect(t.snapshot().compressions).toBe(1);
  });
});

describe('cost continues across reconnect (spec criterion 6)', () => {
  it('one tracker per call: totals before and after the reconnect add up', () => {
    const t = createLiveCostTracker(RATES);
    t.observeUsage(usage(2000, 100));
    t.commitTurn();
    const beforeReconnect = t.snapshot();
    t.markReconnect();
    t.observeUsage(usage(2300, 120)); // 새 세션의 첫 턴 스냅샷
    t.commitTurn();
    t.addAudioInSec(1.5);
    t.addAudioOutSec(2.5);
    const { usage: total, cost_usd } = t.finalize();
    expect(beforeReconnect.resumes).toBe(0);
    expect(total.resumes).toBe(1);
    expect(total.prompt_tokens).toBe(2000 + 2300);
    expect(total.output_tokens).toBe(100 + 120);
    expect(total.peak_prompt).toBe(2300);
    expect(total).toMatchObject({ audio_in_sec: 1.5, audio_out_sec: 2.5 });
    expect(cost_usd).toBeGreaterThan(liveMeasuredCostUsd({ inAudio: 2000, inText: 0, outAudio: 100, outText: 0, thoughts: 0 }, RATES));
    expect(cost_usd).toBeCloseTo(liveMeasuredCostUsd({ inAudio: 4300, inText: 0, outAudio: 220, outText: 0, thoughts: 0 }, RATES), 12);
  });

  it('a new tracker seeded from the previous session total continues from it', () => {
    const first = createLiveCostTracker(RATES);
    first.observeUsage(usage(2000, 100));
    first.addAudioInSec(10);
    const carry = first.carryOver();
    const second = createLiveCostTracker(RATES, carry);
    second.markReconnect();
    second.observeUsage(usage(2300, 120));
    const { usage: total, cost_usd } = second.finalize();
    expect(total.prompt_tokens).toBe(4300);
    expect(total.audio_in_sec).toBe(10);
    expect(total.resumes).toBe(1);
    expect(cost_usd).toBeCloseTo(liveMeasuredCostUsd({ inAudio: 4300, inText: 0, outAudio: 220, outText: 0, thoughts: 0 }, RATES), 12);
    // 승계 원본은 바뀌지 않는다
    expect(carry.totals.promptTokens).toBe(2000);
  });

  it('a snapshot with the same prompt count right after a reconnect is a new request, not a replay', () => {
    const t = createLiveCostTracker(RATES);
    t.observeUsage(usage(1000, 10));
    t.markReconnect();
    t.observeUsage(usage(1000, 10));
    expect(t.finalize().usage.prompt_tokens).toBe(2000);
  });
});

describe('failed calls are counted too', () => {
  it('finalize prices whatever was observed even when the call failed before any turn completed', () => {
    const t = createLiveCostTracker(RATES);
    t.observeUsage(usage(400, 5));
    expect(t.finalize().cost_usd).toBeGreaterThan(0);
  });

  it('sumLiveCostUsd adds every call regardless of status', () => {
    expect(sumLiveCostUsd([{ live_cost_usd: 0.25 }, { live_cost_usd: 0.05 }, { live_cost_usd: Number.NaN }])).toBeCloseTo(0.3, 12);
  });
});

/**
 * S5-3 수용 5: 전달받은 구 앱 `liveUsage.ts` 원본 테스트(`tests/liveUsage.test.ts`)의 파싱·누적 벡터를 그대로 옮겨
 * 이 저장소의 `liveCost`가 같은 값을 내는지 본다. 기대값은 원본 단언의 숫자 그대로다.
 * 원본의 「재연결 = 빈 pending에 commitTurn()」은 여기서 `markReconnect()`(커밋 + resumes +1)로 부른다.
 * 알려진 차이 1건(의도): 재연결 직후 같은 프롬프트 수 스냅샷을 원본은 앞 턴 재개방으로, 이 저장소는 새 요청으로 센다(위 describe 참고).
 */
describe('S5-3 acceptance 5: parity with the original liveUsage.test.ts vectors', () => {
  it('parse: AUDIO/TEXT/other modalities split with thoughts, cached and raw sums', () => {
    expect(
      parseUsageMetadata({
        promptTokenCount: 350,
        cachedContentTokenCount: 40,
        responseTokenCount: 180,
        thoughtsTokenCount: 25,
        totalTokenCount: 555,
        promptTokensDetails: [
          { modality: 'AUDIO', tokenCount: 200 },
          { modality: 'TEXT', tokenCount: 100 },
          { modality: 'IMAGE', tokenCount: 30 },
          { modality: 'VIDEO', tokenCount: 20 },
        ],
        responseTokensDetails: [
          { modality: 'AUDIO', tokenCount: 150 },
          { modality: 'TEXT', tokenCount: 20 },
          { modality: 'DOCUMENT', tokenCount: 10 },
        ],
      }),
    ).toEqual({
      turns: 1, inAudio: 200, inText: 150, outAudio: 150, outText: 30, thoughts: 25, cached: 40,
      promptTokens: 350, responseTokens: 180, totalTokens: 555, unsplitPromptTokens: 0,
    });
  });

  it('parse: no details → audio fallback with unsplitPromptTokens; candidatesTokenCount alias', () => {
    expect(parseUsageMetadata({ promptTokenCount: 420, responseTokenCount: 130, totalTokenCount: 550, promptTokensDetails: [] })).toEqual({
      turns: 1, inAudio: 420, inText: 0, outAudio: 130, outText: 0, thoughts: 0, cached: 0,
      promptTokens: 420, responseTokens: 130, totalTokens: 550, unsplitPromptTokens: 420,
    });
    expect(parseUsageMetadata({ promptTokenCount: 100, candidatesTokenCount: 75, thoughtsTokenCount: 15, totalTokenCount: 190 })).toEqual({
      turns: 1, inAudio: 100, inText: 0, outAudio: 75, outText: 0, thoughts: 15, cached: 0,
      promptTokens: 100, responseTokens: 75, totalTokens: 190, unsplitPromptTokens: 100,
    });
  });

  it('parse: malformed payloads return null and partially valid ones keep only the valid numbers', () => {
    const bad: unknown[] = [
      null, undefined, 'usage', 123, [], {},
      { promptTokenCount: -10, responseTokenCount: Number.NaN, totalTokenCount: Number.POSITIVE_INFINITY },
      { promptTokenCount: '100', responseTokenCount: true, thoughtsTokenCount: null },
      { promptTokensDetails: 'not-an-array', responseTokensDetails: { modality: 'AUDIO', tokenCount: 50 } },
      { promptTokensDetails: [null, 'bad', { modality: 'AUDIO', tokenCount: '50' }, { modality: 'TEXT', tokenCount: -5 }] },
    ];
    for (const input of bad) expect(parseUsageMetadata(input)).toBeNull();
    expect(
      parseUsageMetadata({
        promptTokenCount: 200,
        responseTokenCount: -99,
        thoughtsTokenCount: Number.NaN,
        promptTokensDetails: [null, { modality: 'AUDIO', tokenCount: 120 }, { modality: 'TEXT', tokenCount: 'bad' }, { modality: 'TEXT', tokenCount: -5 }, { modality: 'TEXT', tokenCount: 80 }],
      }),
    ).toEqual({
      turns: 1, inAudio: 120, inText: 80, outAudio: 0, outText: 0, thoughts: 0, cached: 0,
      promptTokens: 200, responseTokens: 0, totalTokens: 0, unsplitPromptTokens: 0,
    });
  });

  it('accumulate: last-wins in a turn, sum across turns, keep totals across a reconnect, finalize the pending turn once', () => {
    const t = createLiveCostTracker(RATES);
    // 턴 1: 커밋 전 스냅샷 세 개 → 마지막 것만.
    t.observeUsage({ promptTokenCount: 100, responseTokenCount: 20, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 100 }], responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 20 }] });
    t.observeUsage({ promptTokenCount: 100, responseTokenCount: 60, thoughtsTokenCount: 10, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 100 }], responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 60 }] });
    expect(t.snapshot().output_tokens).toBe(60 + 10); // 진행 중 턴을 포함하되 커밋하지 않는다
    t.observeUsage({ promptTokenCount: 100, responseTokenCount: 80, thoughtsTokenCount: 12, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 100 }], responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 80 }] });
    t.commitTurn();
    // 턴 2.
    t.observeUsage({
      promptTokenCount: 250,
      responseTokenCount: 90,
      promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 200 }, { modality: 'TEXT', tokenCount: 50 }],
      responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 70 }, { modality: 'TEXT', tokenCount: 20 }],
    });
    t.commitTurn();
    // 재연결(빈 pending 커밋은 합계를 바꾸지 않는다) 뒤 턴 3은 종료 때까지 pending.
    t.markReconnect();
    t.observeUsage({ promptTokenCount: 300, candidatesTokenCount: 50 });

    const totals = t.carryOver().totals; // finalize와 같은 커밋 + 전체 분해값
    expect(totals).toMatchObject({ turns: 3, inAudio: 100 + 200 + 300, inText: 50, outAudio: 80 + 70 + 50, outText: 20, thoughts: 12, unsplitPromptTokens: 300 });
    const first = t.finalize();
    expect(t.finalize()).toEqual(first); // 두 번 불러도 이중 집계 없음
    expect(first.usage.resumes).toBe(1);
    // 원가식은 구 앱 `liveMeasuredCostUsd`와 같다: (inAudio·3 + inText·0.75 + outAudio·12 + (outText+thoughts)·4.5) / 1M.
    expect(first.cost_usd).toBeCloseTo((600 * 3 + 50 * 0.75 + 200 * 12 + (20 + 12) * 4.5) / 1_000_000, 12);
  });
});
