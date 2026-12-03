/**
 * 역할별 모델 ID와 단가표의 단일 출처(SSOT). 모델 이름 문자열은 서버에서 이 파일에만 둔다
 * (server/domain·server/modules는 정적 가드 5가 `gemini-` 리터럴을 막는다).
 * 도메인·모듈은 모델 이름을 모르고 역할(`ModelRole`)과 단가(`PRICING_RATES`)만 쓴다.
 */

export type ModelRole = 'live' | 'review' | 'lecture_script' | 'lecture_quiz' | 'coach' | 'stt' | 'tts';

export const MODEL_IDS = {
  // 찬식님 2026-12-03 t752u: 비교 없이 Live 엔진은 Gemini 4 Live.
  live: 'gemini-4-live',
  text: 'gemini-3.8-flash',
  stt: 'gemini-3.5-transcribe',
  tts: 'gemini-3.8-flash-tts',
} as const;

export const ROLE_MODEL_IDS: Readonly<Record<ModelRole, string>> = {
  live: MODEL_IDS.live,
  review: MODEL_IDS.text,
  lecture_script: MODEL_IDS.text,
  lecture_quiz: MODEL_IDS.text,
  coach: MODEL_IDS.text,
  stt: MODEL_IDS.stt,
  tts: MODEL_IDS.tts,
};

export function modelIdForRole(role: ModelRole): string {
  return ROLE_MODEL_IDS[role];
}

/**
 * countTokens에 넣는 모델. Live 통화 모델(`gemini-4-live`)은 countTokens를 지원하지 않고
 * bidiGenerateContent만 받는다(2026-12-03 실호출 400). 지시서 토큰 수는 countTokens를 받는
 * 텍스트 모델로 센다. 오프라인 추정은 쓰지 않는다. 통화 엔진 모델은 `MODEL_IDS.live` 그대로다.
 */
export const COUNT_TOKENS_MODEL_ID = MODEL_IDS.text;

/**
 * 단가표(USD / 1M 토큰, 별도 표기 제외). 구 앱 `PRICING_RATES`(aistudio pricing 2026-11-25) 이식본.
 * Gemini 4 Live 단가는 [미확인]이다. 구 앱 값을 그대로 두고, 통화 단가 튜닝은 S2b에서 한다.
 */
export const PRICING_RATES = {
  liveInTextPer1M: 0.75,
  liveInAudioPer1M: 3,
  liveOutAudioPer1M: 12,
  liveOutTextPer1M: 4.5,
  sttInAudioPer1M: 2,
  sttOutTextPer1M: 12,
  textInPer1M: 0.75,
  textOutPer1M: 3.75,
  ttsInPer1M: 0.5,
  ttsOutAudioPer1M: 9,
  sttPerMinuteAssembly: 0.006,
  ttsPer1kCharsElevenLabs: 0.015,
  sieEmbedPer1MTokens: 0.06,
} as const;

export type PricingRates = typeof PRICING_RATES;
