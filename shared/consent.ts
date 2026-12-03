/**
 * 녹음 동의 문구 정본(업무지시서 Part1 §1.6, 설계서 v1.8 §3, 찬식님 승인본 2026-12-02 22:47 KST).
 * 한 문단 원문 그대로다. 임의 수정 금지(찬식님 승인 없이 바꾸지 않는다).
 * 서버는 이 상수로 동의 문구 판을 기록하고, 클라이언트(Onboarding·Settings)도 같은 상수를 그대로 보여 준다.
 * 정본 위치는 `shared/consent.ts`(클라이언트가 server/ 코드를 import하지 않게 shared로 옮김). `server/config/consent.ts`는 같은 이름으로 다시 내보낸다.
 * `tests/server/account/consent.test.ts`가 업무지시서 §1.6 코드 블록과 바이트 단위로 같은지 확인한다.
 */
export const RECORDING_CONSENT_TEXT =
  '원콜은 통화 음성(내 목소리와 AI 목소리를 함께 녹음한 파일)과, 그 통화 내용으로 만든 복습 강의를 14일 동안 보관합니다. 보관 장소는 서비스 운영자의 개인 구글 드라이브에 있는 원콜 전용 폴더입니다. 통화 음성은 대화와 분석을 위해 Google Gemini로 전송되어 처리됩니다. 공개 링크로 공유하지 않으며, 재생은 로그인한 본인만 서버를 통해 할 수 있습니다. 음성 파일은 14일이 지나면 자동 삭제되고, 통화 전사와 실수 기록 같은 텍스트는 계정을 삭제할 때까지 보관됩니다. 운영자가 서비스 운영과 장애 확인을 위해 파일에 접근할 수 있습니다. 설정에서 동의를 철회하거나 계정 삭제를 요청할 수 있으며, 계정을 삭제하면 파일을 바로 지웁니다. 동의하지 않으면 통화를 시작할 수 없습니다.';

/**
 * 동의 문구 판 식별자. 업무지시서는 이 값을 `[제안]`으로 표기하고 구체 값을 주지 않았다(찬식님 확인 대기).
 * 확정된 것처럼 보이는 값을 지어내지 않으려고 미확정이 드러나는 자리 표시 값을 둔다.
 * 값이 확정되면 이 줄과 `CONSENT_VERSION_CONFIRMED`만 바꾼다. 문구가 바뀌면 판 값도 올려야 한다.
 */
// TODO(찬식님 확인 대기): CONSENT_VERSION 값 미확정
export const CONSENT_VERSION = 'PENDING-CONFIRMATION-consent-v1' as const;

/** CONSENT_VERSION 값이 찬식님께 확정되면 true로 바꾼다. false인 동안 운영 반영 전에 EL이 값을 확인해야 한다. */
export const CONSENT_VERSION_CONFIRMED = false as const;
