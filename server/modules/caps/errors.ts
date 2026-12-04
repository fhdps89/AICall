import type { CapCode } from './limits.js';

const CAP_MESSAGES_KO: Record<CapCode, string> = {
  CAP_CALL_SEC: '오늘 통화할 수 있는 시간이 1분도 남지 않았어요. 내일 다시 걸어 주세요.',
  CAP_CALL_STARTS: '오늘은 통화를 더 시작할 수 없어요. 내일 다시 걸어 주세요.',
  CAP_LECTURE: '오늘은 강의를 더 만들 수 없어요. 내일 다시 시도해 주세요.',
  CAP_TTS: '오늘 음성 생성 한도에 이르렀어요. 내일 다시 시도해 주세요.',
  CAP_COACH: '오늘은 코치와 더 이야기할 수 없어요. 내일 다시 시도해 주세요.',
};

/** 상한 429의 사용자 문구(§3.3 `CAP_*`). */
export function capMessageKo(code: CapCode): string {
  return CAP_MESSAGES_KO[code];
}

/** 개인 상한 초과(429). 오류 처리기가 `{error: code, message_ko}`로 응답한다. */
export class CapExceededError extends Error {
  readonly httpStatus = 429;
  readonly messageKo: string;
  constructor(readonly code: CapCode) {
    super(code);
    this.name = 'CapExceededError';
    this.messageKo = capMessageKo(code);
  }
}
