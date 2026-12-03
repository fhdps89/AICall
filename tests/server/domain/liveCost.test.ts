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
