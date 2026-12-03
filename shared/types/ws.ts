import type { EndReason } from './entities.js';

// API-11 프레임
// Client -> Server: 텍스트 {type:'init', call_id} 1회, 이후 바이너리 [4B uint32BE seq + 16kHz 16-bit mono PCM].
export type ClientWsEvent =
  | { type: 'ready' }
  | { type: 'audio'; seq: number }
  | { type: 'resuming' }
  | { type: 'resumed' }
  | { type: 'remaining_sec'; value: number }
  | { type: 'ended'; end_reason: EndReason }
  // [보완] S2-2: 에코 게이트는 AI 턴이 끝난 뒤(재생 큐 잔여 + 50ms) 마이크를 다시 연다. 턴 끝을 알려야 하므로 더했다.
  | { type: 'turn_complete' };
// remaining_sec: 상한 남은 초를 30초마다 보낸다 (v1.1 복구)
// live_transcript·usage 이벤트는 클라이언트로 보내지 않는다 (v1.1 복구)

/** 클라이언트가 처음 한 번 보내는 텍스트 프레임. 토큰·쿠키는 싣지 않는다(인증은 업그레이드 때 세션 쿠키로 끝난다). */
export interface CallInitFrame {
  type: 'init';
  call_id: string;
}

/** WS 경로. 쿼리 문자열은 받지 않는다(토큰을 URL에 싣지 않는다). */
export const CALL_WS_PATH = '/ws/call';

/** 바이너리 프레임 앞 seq 길이(바이트, uint32 big-endian). Server -> Client 바이너리는 머리 없는 24kHz 16-bit mono PCM이다. */
export const CALL_WS_SEQ_BYTES = 4;

/**
 * 서버가 소켓을 닫을 때 쓰는 코드. 1000은 정상 종료(`ended` 이벤트 뒤)다.
 * 클라이언트가 1000으로 닫으면 사용자 끊기(`user_hangup`), 그 밖의 닫힘은 `network_drop`으로 본다.
 */
export const CALL_WS_CLOSE = {
  NORMAL: 1000,
  /** init 형식 오류, init 전 바이너리 */
  BAD_REQUEST: 4400,
  /** 동의 없음·계정 사용 중지 */
  FORBIDDEN: 4403,
  /** 발급되지 않았거나 남의 call_id(존재 여부를 구분하지 않는다) */
  NOT_FOUND: 4404,
  /** 두 번째 init, 이미 시작한 call_id, 같은 사용자의 다른 통화가 진행 중 */
  CONFLICT: 4409,
  /** 남은 하루 상한 부족 */
  LIMIT: 4429,
  /** 엔진 연결 실패 */
  ENGINE_UNAVAILABLE: 4503,
} as const;
