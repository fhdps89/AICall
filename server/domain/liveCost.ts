import type { LiveUsageTotal } from '../adapters/liveEngine.js';

/**
 * Live 통화 원가(S2-1). 구 앱 `liveUsage.ts`(누적기)와 `liveMeasuredCostUsd`(원가식) 이식본.
 * 단가는 호출하는 쪽이 넘긴다(`adapters/models.ts`의 `PRICING_RATES`). 모델 이름은 여기에 없다.
 *
 * Gemini Live의 `usageMetadata`는 턴 단위 스냅샷이다(그 턴의 컨텍스트 재청구분 포함).
 * - 턴 안: 마지막 스냅샷만 유지(last-wins). 프롬프트 토큰 수가 다른 스냅샷은 다른 요청이라 앞 것을 먼저 커밋한다.
 * - 턴 종료·재연결·종료: 진행 중 스냅샷을 합계에 커밋한다.
 * 한 통화의 누적기는 재연결을 넘어 하나를 쓴다. 그래서 재연결 뒤 원가가 이전 세션 합계에 이어서 쌓인다.
 * 실패한 통화(첫 턴 수신 실패 등)도 관측된 사용량은 그대로 원가에 들어간다.
 */

export interface LiveRates {
  liveInTextPer1M: number;
  liveInAudioPer1M: number;
  liveOutAudioPer1M: number;
  liveOutTextPer1M: number;
}

export interface LiveUsageTotals {
  turns: number;
  inAudio: number;
  inText: number;
  outAudio: number;
  outText: number;
  thoughts: number;
  cached: number;
  promptTokens: number;
  responseTokens: number;
  totalTokens: number;
  unsplitPromptTokens: number;
}

function emptyTotals(): LiveUsageTotals {
  return {
    turns: 0,
    inAudio: 0,
    inText: 0,
    outAudio: 0,
    outText: 0,
    thoughts: 0,
    cached: 0,
    promptTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    unsplitPromptTokens: 0,
  };
}

function addTotals(a: LiveUsageTotals, b: LiveUsageTotals): LiveUsageTotals {
  return {
    turns: a.turns + b.turns,
    inAudio: a.inAudio + b.inAudio,
    inText: a.inText + b.inText,
    outAudio: a.outAudio + b.outAudio,
    outText: a.outText + b.outText,
    thoughts: a.thoughts + b.thoughts,
    cached: a.cached + b.cached,
    promptTokens: a.promptTokens + b.promptTokens,
    responseTokens: a.responseTokens + b.responseTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    unsplitPromptTokens: a.unsplitPromptTokens + b.unsplitPromptTokens,
  };
}

function posNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function splitDetails(details: unknown): { audio: number; text: number } {
  let audio = 0;
  let text = 0;
  if (!Array.isArray(details)) return { audio, text };
  for (const item of details) {
    if (!item || typeof item !== 'object') continue;
    const count = posNum((item as Record<string, unknown>).tokenCount);
    if (count === 0) continue;
    const rawModality = (item as Record<string, unknown>).modality;
    const modality = typeof rawModality === 'string' ? rawModality.toUpperCase() : '';
    if (modality === 'AUDIO') {
      audio += count;
    } else {
      text += count;
    }
  }
  return { audio, text };
}

/** `usageMetadata`의 `promptTokenCount`. 없거나 숫자가 아니면 null(수신 판정이 `RECEIPT_CHECK_MODE`로 처리). */
export function promptTokenCountOf(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = (raw as Record<string, unknown>).promptTokenCount;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 단일 usageMetadata를 1턴 스냅샷(turns=1)으로 파싱한다. 유효한 토큰이 전혀 없으면 null. */
export function parseUsageMetadata(raw: unknown): LiveUsageTotals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const promptTokens = posNum(obj.promptTokenCount);
  const responseTokens = posNum(obj.responseTokenCount) || posNum(obj.candidatesTokenCount);
  const totalTokens = posNum(obj.totalTokenCount);
  const thoughts = posNum(obj.thoughtsTokenCount);
  const cached = posNum(obj.cachedContentTokenCount);

  const promptSplit = splitDetails(obj.promptTokensDetails);
  let inAudio = promptSplit.audio;
  const inText = promptSplit.text;
  let unsplitPromptTokens = 0;
  if (inAudio + inText === 0 && promptTokens > 0) {
    // 모달리티 세부 정보가 없으면 보수적으로 단가가 높은 입력 오디오로 집계하고 진단 카운터에 남긴다.
    inAudio = promptTokens;
    unsplitPromptTokens = promptTokens;
  }

  const responseSplit = splitDetails(obj.responseTokensDetails);
  let outAudio = responseSplit.audio;
  const outText = responseSplit.text;
  if (outAudio + outText === 0 && responseTokens > 0) {
    outAudio = responseTokens;
  }

  if (
    inAudio === 0 &&
    inText === 0 &&
    outAudio === 0 &&
    outText === 0 &&
    thoughts === 0 &&
    cached === 0 &&
    promptTokens === 0 &&
    responseTokens === 0 &&
    totalTokens === 0
  ) {
    return null;
  }
  return {
    turns: 1,
    inAudio,
    inText,
    outAudio,
    outText,
    thoughts,
    cached,
    promptTokens,
    responseTokens,
    totalTokens,
    unsplitPromptTokens,
  };
}

/** 측정 토큰으로 원가(USD)를 계산한다. `outText`와 `thoughts`는 같은 단가(`liveOutTextPer1M`). */
export function liveMeasuredCostUsd(
  tokens: Pick<LiveUsageTotals, 'inAudio' | 'inText' | 'outAudio' | 'outText' | 'thoughts'>,
  rates: LiveRates,
): number {
  return (
    (tokens.inAudio * rates.liveInAudioPer1M +
      tokens.inText * rates.liveInTextPer1M +
      tokens.outAudio * rates.liveOutAudioPer1M +
      (tokens.outText + tokens.thoughts) * rates.liveOutTextPer1M) /
    1_000_000
  );
}

/** 상태 문서에 쓸 수 있는 이전 세션 합계(재연결·재시작 승계용). 계산에 필요한 토큰 분해값을 모두 담는다. */
export interface LiveCostCarry {
  totals: LiveUsageTotals;
  audio_in_sec: number;
  audio_out_sec: number;
  compressions: number;
  peak_prompt: number;
  resumes: number;
}

export interface LiveCostTracker {
  /** usageMetadata 스냅샷을 관측한다. */
  observeUsage(raw: unknown): void;
  /** 턴 끝: 진행 중 스냅샷을 합계에 커밋한다. */
  commitTurn(): void;
  /**
   * 턴 끝의 프롬프트 토큰 수로 압축 횟수를 센다. 이전 턴보다 줄었으면 컨텍스트 압축 1회.
   * 재연결 뒤 첫 턴(`afterReconnect`)은 새 소켓의 첫 값이라 비교에서 뺀다.
   */
  recordTurnPrompt(promptTokens: number | null, opts?: { afterReconnect?: boolean }): void;
  addAudioInSec(sec: number): void;
  addAudioOutSec(sec: number): void;
  /** 재연결: 진행 중 턴을 커밋하고(같은 스냅샷 재개방 방지) `resumes`를 1 올린다. 합계는 이어진다. */
  markReconnect(): void;
  snapshot(): LiveUsageTotal;
  /** 마지막 커밋 뒤 합계와 원가. 실패한 통화도 관측된 만큼 계산한다. */
  finalize(): { usage: LiveUsageTotal; cost_usd: number };
  /** 이전 세션 합계로 새 트래커를 이어 만들 때 쓰는 값. */
  carryOver(): LiveCostCarry;
}

export function createLiveCostTracker(rates: LiveRates, carry?: LiveCostCarry): LiveCostTracker {
  let committed: LiveUsageTotals = carry ? { ...carry.totals } : emptyTotals();
  let pending: LiveUsageTotals | null = null;
  // 직전에 커밋한 스냅샷과 그 커밋 전 합계. 같은 요청(프롬프트 토큰 수 동일)의 스냅샷이 커밋 뒤에 다시 오면
  // 새 턴으로 더하지 않고 그 턴을 다시 연다(이중 집계 방지).
  let lastCommitted: LiveUsageTotals | null = null;
  let committedBeforeLast: LiveUsageTotals = emptyTotals();
  let peakPrompt = carry?.peak_prompt ?? 0;
  let compressions = carry?.compressions ?? 0;
  let resumes = carry?.resumes ?? 0;
  let audioInSec = carry?.audio_in_sec ?? 0;
  let audioOutSec = carry?.audio_out_sec ?? 0;
  let previousTurnPrompt: number | null = null;

  const commitTurn = (): void => {
    if (!pending) return;
    committedBeforeLast = committed;
    lastCommitted = pending;
    committed = addTotals(committed, pending);
    pending = null;
  };

  const current = (): LiveUsageTotals => (pending ? addTotals(committed, pending) : committed);

  const toTotal = (t: LiveUsageTotals): LiveUsageTotal => ({
    prompt_tokens: t.promptTokens,
    output_tokens: t.outAudio + t.outText + t.thoughts,
    total_tokens: t.totalTokens,
    audio_in_sec: audioInSec,
    audio_out_sec: audioOutSec,
    compressions,
    peak_prompt: peakPrompt,
    resumes,
  });

  return {
    observeUsage(raw: unknown): void {
      const parsed = parseUsageMetadata(raw);
      if (!parsed) return;
      if (parsed.promptTokens > peakPrompt) peakPrompt = parsed.promptTokens;
      // 프롬프트 수가 달라졌다면 앞 요청의 스냅샷이 turnComplete 뒤에 늦게 도착한 것이므로 덮어쓰지 않고 먼저 커밋한다.
      if (pending && pending.promptTokens !== parsed.promptTokens) commitTurn();
      if (!pending && lastCommitted && lastCommitted.promptTokens === parsed.promptTokens) {
        committed = committedBeforeLast;
        lastCommitted = null;
      }
      pending = parsed;
    },
    commitTurn,
    recordTurnPrompt(promptTokens, opts): void {
      if (promptTokens === null) return;
      if (!opts?.afterReconnect && previousTurnPrompt !== null && promptTokens < previousTurnPrompt) {
        compressions += 1;
      }
      previousTurnPrompt = promptTokens;
    },
    addAudioInSec(sec: number): void {
      audioInSec += sec;
    },
    addAudioOutSec(sec: number): void {
      audioOutSec += sec;
    },
    markReconnect(): void {
      commitTurn();
      lastCommitted = null;
      resumes += 1;
    },
    snapshot: () => toTotal(current()),
    finalize(): { usage: LiveUsageTotal; cost_usd: number } {
      commitTurn();
      return { usage: toTotal(committed), cost_usd: liveMeasuredCostUsd(committed, rates) };
    },
    carryOver(): LiveCostCarry {
      commitTurn();
      return {
        totals: { ...committed },
        audio_in_sec: audioInSec,
        audio_out_sec: audioOutSec,
        compressions,
        peak_prompt: peakPrompt,
        resumes,
      };
    },
  };
}

/** 여러 통화의 Live 원가 합. 상태와 무관하게(실패한 통화 포함) 기록된 `live_cost_usd`를 모두 더한다. */
export function sumLiveCostUsd(calls: ReadonlyArray<{ live_cost_usd: number }>): number {
  return calls.reduce((sum, call) => sum + (Number.isFinite(call.live_cost_usd) ? call.live_cost_usd : 0), 0);
}
