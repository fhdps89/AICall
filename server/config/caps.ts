/**
 * real 계정 수 상한(찬식님 + 10명, 설계서 §9). kind=test 계정은 세지 않고 상한도 없다.
 * 일일 통화·강의 상한 등 나머지 상한 상수는 해당 단계(S2-2, S5-3)에서 이 파일에 더한다.
 */
export const REAL_ACCOUNT_LIMIT = 11;

// --- 통화(S2-2). 값은 업무지시서 Part3 §6.3 상수표. [제안치]는 설계서 표기 그대로다. ---

/** 하루 통화 상한(초). real 600초(확정), test 1800초(30분, [제안치]). */
export const DAILY_CALL_SEC_LIMIT = { real: 600, test: 1800 } as const;
/** 시작할 때 남은 상한이 이 값 미만이면 시작을 거부한다([제안치]). */
export const CALL_MIN_START_REMAINING_SEC = 60;
/** 통화 중 남은 상한이 이 값이 되면 마무리 유도를 한 번 주입한다([제안치]). */
export const CALL_WRAP_UP_REMAINING_SEC = 60;
/** 하트비트 기록 간격(초). 마지막 기록에서 이만큼 지난 뒤 처음 처리하는 프레임에서 쓴다. */
export const CALL_HEARTBEAT_INTERVAL_SEC = 60;
/** `live`인데 하트비트가 이 시간을 넘게 끊기면 `reviews/run`이 `server_restart`로 닫는다([제안치]). */
export const CALL_STUCK_LIVE_SEC = 120;
/** `created`·`connecting`에 이 시간을 넘게 머물면 `reviews/run`이 `failed`로 닫는다(초기 정체). */
export const CALL_STUCK_SETUP_SEC = 60;
/** 인출 유도 주입 시각(통화 경과 초). 대상 1·2·3 차례([제안치]). */
export const RETRIEVAL_NUDGE_OFFSETS_SEC = [120, 270, 420] as const;
/** 통화 한 건의 「다시 말해 보기」 대상 최대 수. */
export const RETRIEVAL_TARGETS_MAX = 3;
/** 클라이언트에 남은 상한(`remaining_sec`)을 알리는 간격(초). */
export const CALL_REMAINING_NOTICE_SEC = 30;
