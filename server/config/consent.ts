/**
 * 동의 문구 정본과 문구 판은 `shared/consent.ts`에 있다(클라이언트도 같은 값을 쓰도록 shared로 옮김).
 * 서버 코드와 업무지시서가 말하는 위치(`server/config/consent.ts`)를 그대로 쓰도록 여기서 다시 내보낸다.
 * 값 확정(CONSENT_VERSION·CONSENT_VERSION_CONFIRMED)은 `shared/consent.ts` 두 줄만 바꾼다.
 */
export { CONSENT_VERSION, CONSENT_VERSION_CONFIRMED, RECORDING_CONSENT_TEXT } from '../../shared/consent.js';
