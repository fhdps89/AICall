/**
 * 레벨 내부 산출(S5b-1, TG 4512 5-1). 저장 필드가 없고 화면에 표시하지 않으며 진도와 연동하지 않는다.
 * 코치 도구 `get_mistake_stats`가 부를 때만 계산해 그 결과에 넣는다(코치가 다음 방향을 제안할 때 참고).
 *
 * 입력은 최근 30일 실수 통계(유형별 건수, 졸업률)뿐이다. 같은 통계면 같은 레벨이다(시계·난수·저장소를 쓰지 않는다).
 * 구간 기준값은 모두 [제안치]이며, 고정 입력 몇 개의 결과표를 PR 보고서에 붙여 찬식님이 확인한다.
 */

export type CefrBand = 'A2' | 'B1_low' | 'B1_high' | 'B2';

/** 통계 창(일). */
export const LEVEL_WINDOW_DAYS = 30;
/** 이 건수 미만이면 표본이 작다고 보고 기본값 B1_low를 낸다. [제안치] */
export const LEVEL_MIN_SAMPLE = 5;
/** 말 막힘·한국어 대체 비율이 이 값 이상이면 A2. [제안치] */
export const LEVEL_A2_BREAKDOWN_SHARE = 0.5;
/** 말 막힘·한국어 대체 비율이 이 값 이상이면 B1_low. [제안치] */
export const LEVEL_B1_LOW_BREAKDOWN_SHARE = 0.25;
/** B2 조건: 졸업률 이 값 이상. [제안치] */
export const LEVEL_B2_GRADUATION_RATE = 0.5;
/** B2 조건: 「너무 단순」 비율 이 값 이상(문법은 맞고 표현만 올릴 단계). [제안치] */
export const LEVEL_B2_TOO_SIMPLE_SHARE = 0.5;

export interface MistakeStats {
  window_days: number;
  /** 유형별 건수(창 안에 생긴 실수, 사용자가 지운 것 제외). */
  counts: { grammar: number; blocked: number; korean_fallback: number; too_simple: number };
  total: number;
  graduated: number;
  /** 졸업 수 / 전체. 전체가 0이면 0. */
  graduation_rate: number;
}

export interface MistakeStatInput {
  category: 'grammar' | 'blocked' | 'korean_fallback' | 'too_simple';
  status: 'due_lecture' | 'due_call' | 'graduated' | 'dismissed';
  /** 생성 시각 ms. */
  created_at_ms: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** 최근 30일 실수 목록 → 통계. 사용자가 지운(`dismissed`) 항목은 뺀다. */
export function buildMistakeStats(mistakes: readonly MistakeStatInput[], nowMs: number): MistakeStats {
  const since = nowMs - LEVEL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const counts = { grammar: 0, blocked: 0, korean_fallback: 0, too_simple: 0 };
  let graduated = 0;
  for (const m of mistakes) {
    if (m.status === 'dismissed' || !(m.created_at_ms >= since && m.created_at_ms <= nowMs)) continue;
    counts[m.category] += 1;
    if (m.status === 'graduated') graduated += 1;
  }
  const total = counts.grammar + counts.blocked + counts.korean_fallback + counts.too_simple;
  return { window_days: LEVEL_WINDOW_DAYS, counts, total, graduated, graduation_rate: total === 0 ? 0 : round3(graduated / total) };
}

/**
 * 통계 → 레벨 구간. 판정 순서:
 *  1) 전체 5건 미만 → B1_low(표본 부족 기본값)
 *  2) (말 막힘 + 한국어 대체) / 전체 ≥ 0.5 → A2
 *  3) 같은 비율 ≥ 0.25 → B1_low
 *  4) 졸업률 ≥ 0.5 이고 「너무 단순」/ 전체 ≥ 0.5 → B2
 *  5) 나머지 → B1_high
 */
export function estimateLevel(stats: MistakeStats): { level: CefrBand; sample_small: boolean } {
  if (stats.total < LEVEL_MIN_SAMPLE) return { level: 'B1_low', sample_small: true };
  const breakdownShare = (stats.counts.blocked + stats.counts.korean_fallback) / stats.total;
  if (breakdownShare >= LEVEL_A2_BREAKDOWN_SHARE) return { level: 'A2', sample_small: false };
  if (breakdownShare >= LEVEL_B1_LOW_BREAKDOWN_SHARE) return { level: 'B1_low', sample_small: false };
  const tooSimpleShare = stats.counts.too_simple / stats.total;
  if (stats.graduation_rate >= LEVEL_B2_GRADUATION_RATE && tooSimpleShare >= LEVEL_B2_TOO_SIMPLE_SHARE) {
    return { level: 'B2', sample_small: false };
  }
  return { level: 'B1_high', sample_small: false };
}
