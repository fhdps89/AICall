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

// --- 강의·TTS·잡(S4-1). 값은 업무지시서 Part3 §6.3 상수표. [제안치]·[추정]은 설계서 표기 그대로다. ---

/** 강의 잡을 만드는 실행 시각(KST). 이보다 이른 실행은 잡을 만들지 않는다. 재료 스냅샷 기준 시각도 이 시각이다. */
export const LECTURE_JOB_CREATE_KST = '04:00';
/** 완성 강의 길이 창(초). 6분~6분10초(확정). */
export const LECTURE_MIN_SEC = 360;
export const LECTURE_MAX_SEC = 370;
/** 대본 목표 길이(초, [추정]). */
export const LECTURE_TARGET_SEC = 365;
/** 실측이 이 값 미만이면 무음으로 채우지 않고 대본을 보정해 다시 합성한다. */
export const LECTURE_RESYNTH_BELOW_SEC = 352;
/** 360초 미만일 때 마무리 뒤에 붙이는 무음 상한(초). */
export const LECTURE_PAD_MAX_SEC = 8;
/** 조각 사이 무음(ms, 고정). */
export const LECTURE_SEGMENT_GAP_MS = 300;
/** 강의 1편 재료(실수) 상한([제안치]). 남는 것은 다음 날. */
export const LECTURE_ITEMS_MAX = 4;
/** 퀴즈 문항 상한. */
export const LECTURE_QUIZ_MAX = 3;
/** TTS 조각 글자 수 상한([제안치]). */
export const TTS_SEGMENT_MAX_CHARS = 600;
/** Flex 등급 1회 시도 시간(ms). 넘으면 일반 등급으로 즉시 바꾼다(레버 5). */
export const TTS_FLEX_TIMEOUT_MS = 20_000;
/** 조각 하나의 전체 타임아웃(ms, [제안치]). Flex 시도 시간을 포함한다. */
export const TTS_SEGMENT_TIMEOUT_MS = 90_000;
/** 조각 길이가 대본 기반 예상의 이 비율 미만이면 무음·누락 실패([제안치]). */
export const TTS_MIN_DURATION_RATIO = 0.5;
/**
 * 대본 기반 예상 길이에 쓰는 낭독 속도(글자/초, [추정]). S0-1 결과표에 값이 아직 없어,
 * 현행 앱 2026-11-22 샘플(5,472자 → 549초, 무음 포함)에서 잡은 값이다. 실측되면 이 값만 바꾼다.
 */
export const TTS_CHARS_PER_SEC = 10;
/** 단계 시도 상한(최초 포함, 길이 실패 포함). */
export const LECTURE_STAGE_ATTEMPTS_MAX = 3;
/** 업로드·검증 시도 상한과 자동 잡의 업로드 재시도 마감(KST). */
export const LECTURE_UPLOAD_ATTEMPTS_MAX = 15;
export const LECTURE_UPLOAD_DEADLINE_KST = '06:30';
/** 실패한 단계·업로드의 다음 시도까지(박스 폴러 10분 틱). */
export const LECTURE_RETRY_DELAY_MS = 10 * 60 * 1000;
/** 리스 길이와 하트비트 간격(초, [제안치]). */
export const LECTURE_LEASE_SEC = 150;
export const LECTURE_HEARTBEAT_SEC = 60;
/** `lectures/run`·재생성 동기 실행의 시간 예산(ms, [제안치]). */
export const LECTURE_RUN_BUDGET_MS = 240_000;
/** 강의 생성 성공 하루 상한(자동 1 + 수동 1). real 확정, test [제안치]. */
export const DAILY_LECTURE_SUCCESS_LIMIT = { real: 2, test: 5 } as const;
/** TTS 성공분 하루 상한(초). real 1,200초 확정, test 3,000초 [제안치]. */
export const DAILY_TTS_SUCCESS_SEC_LIMIT = { real: 1200, test: 3000 } as const;
/** 실패·폐기·재합성 합성 하루 상한(초, TG 4512 2-3). test도 600초([제안치]). */
export const DAILY_TTS_FAILED_SEC_LIMIT = { real: 600, test: 600 } as const;
/**
 * test 계정 운영 경보(`ops_alerts/{date}_TEST_{code}`)를 만들지 여부. S4~S6은 켜 두고 감시가 「[TEST]」 머리말로 보낸다. S7 전환 때 false.
 */
export const TEST_ALERTS_ENABLED: boolean = true;
/** 웹 푸시 발송 창(S5-1, KST). 07:00부터 보내고, 늦게 재생 가능해진 강의·5xx 실패분은 `12:00` 점검까지 보낸다(TG 4512 4-2). */
export const DELIVERIES_FROM_KST = '07:00';
/**
 * 늦은 발송 마감(KST). 「12:00까지」는 12:00 정각 점검을 포함한다: 12:00:00~12:00:59에 도는 실행은 보내고, 12:01:00부터는 보내지 않는다.
 * (10분 틱이라 11:59에 재생 가능해진 강의는 12:00 점검이 보낸다. 12:01에 재생 가능해진 강의는 다음 틱 12:10이라 보내지 않는다.)
 */
export const LATE_DELIVERY_UNTIL_KST = '12:00';
/** 07:15 이후 `deliveries/run`이 대상 가운데 미발송·재생 불가를 보면 `DELIVERY_MISSED`(날짜·종류당 1건). */
export const DELIVERY_ALERT_FROM_KST = '07:15';
/** `deliveries/run` 시간 예산(ms, [제안치]). */
export const DELIVERIES_RUN_BUDGET_MS = 240_000;

// --- 상한 마무리(S5-3). 값은 업무지시서 Part3 §6.3 상수표. [제안치]는 설계서 표기 그대로다. ---

/** 하루 통화 시작 횟수 상한([제안치]). §6.3은 real·test를 나누지 않아 두 버킷 모두 8회다. 9번째 시작이 429 `CAP_CALL_STARTS`. */
export const DAILY_CALL_STARTS_LIMIT = { real: 8, test: 8 } as const;
/** 하루 코치 메시지 상한([제안치]). §6.3은 real·test를 나누지 않아 두 버킷 모두 40건이다. 41번째가 429 `CAP_COACH`. */
export const DAILY_COACH_MSG_LIMIT = { real: 40, test: 40 } as const;
/** `real` 전체 하루 원가가 이 값(USD)을 넘으면(초과, 같으면 아님) `ops_alerts/{date}_COST_CAP` 1건. 차단은 하지 않는다(TG 4512 7-3). */
export const GLOBAL_DAILY_COST_ALERT_USD = 25;

/**
 * §6.3 하루 상한 표(버킷 = 계정 종류 real·test). 상한 판정(`server/modules/caps`)은 이 표만 읽는다.
 * 카운터 필드는 `usage_daily`의 각 소유 모듈 필드다. TTS 성공분과 실패 합성분은 따로 센다(TG 4512 2-3).
 */
export const DAILY_CAP_TABLE = {
  /** 통화 순사용 초(`call_sec_used − call_sec_refunded`). 서버 이상 끊김 보상분은 빠진다. */
  call_sec: DAILY_CALL_SEC_LIMIT,
  /** 통화 시작 횟수(`call_starts`). */
  call_starts: DAILY_CALL_STARTS_LIMIT,
  /** 강의 생성 성공(`lecture_success`, 자동 1 + 수동 1). */
  lecture_success: DAILY_LECTURE_SUCCESS_LIMIT,
  /** TTS 성공 합성 초(`tts_sec_success`). */
  tts_sec_success: DAILY_TTS_SUCCESS_SEC_LIMIT,
  /** TTS 실패·폐기·재합성 초(`tts_sec_failed`). 성공분과 따로 센다. */
  tts_sec_failed: DAILY_TTS_FAILED_SEC_LIMIT,
  /** 코치 메시지 수(`coach_msgs`). */
  coach_msgs: DAILY_COACH_MSG_LIMIT,
} as const;
