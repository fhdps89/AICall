import type { AccountKind, CurriculumId, KstDate } from './common.js';
import type { CoachMemory, PlanChange, PlanIntent } from './entities.js';

/** §3.3 공통 오류 코드. 위에 없는 `INTERNAL`은 처리하지 못한 서버 오류(500)용이다. */
export const API_ERROR_CODES = [
  'INVALID_TOKEN', 'NOT_INVITED', 'ACCOUNT_LIMIT', 'ACCOUNT_DISABLED', 'ALREADY_EXISTS', 'CSRF_FAILED',
  'CONSENT_REQUIRED', 'VALIDATION_FAILED', 'INVALID_TRANSITION', 'NOT_FOUND', 'STALE', 'EXPIRED', 'NOT_TODAY',
  'NOT_READY', 'CHUNK_TOO_LARGE', 'MAINTENANCE', 'DRIVE_UNAVAILABLE', 'CAP_CALL_SEC', 'CAP_CALL_STARTS',
  'CAP_LECTURE', 'CAP_TTS', 'CAP_COACH', 'INTERNAL',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** §3.3 공통 오류 형식. */
export interface ApiError {
  error: string;
  message_ko: string;
}

/** API-01 응답. */
export interface SessionResponse {
  account_exists: boolean;
}

/**
 * 응답에 싣는 계정 요약. 내부 식별자(uid)와 이메일은 싣지 않는다(본인 화면에 필요하지 않고 새어 나갈 이유도 없다).
 * 시각은 ISO 8601 문자열.
 */
export interface AccountView {
  kind: AccountKind;
  timezone: string;
  created_at: string;
  recording_consent_at: string | null;
  recording_consent_version: string | null;
  active_curriculum: CurriculumId;
  active_curriculum_changed_at: string;
  last_seen_date: KstDate;
  status: 'active' | 'disabled';
}

/** API-02 응답(201). */
export interface CreateAccountResponse {
  account: AccountView;
}

/**
 * API-06 응답(202). 계정은 이미 `disabled`로 잠겼다. `files_failed`가 0보다 크면 서버가 `DRIVE_DELETE_FAILED` 경보를 올렸고
 * 남은 파일은 운영자가 정리한다(사용자는 다시 부를 수 없다).
 */
export interface DeleteAccountResponse {
  status: 'disabled';
  files_deleted: number;
  files_failed: number;
}

/** API-07 응답. */
export interface HomeResponse {
  account: AccountView;
  active_curriculum: CurriculumId;
  /** 0부터. 화면 표시는 +1. */
  next_lesson_index: number;
  /** 목록을 모두 마쳤으면 null. */
  lesson_title_en: string | null;
  /** 오늘 강의 요약. 강의 단계(S4-3) 전까지 항상 null. */
  lecture_today: null;
  /** 오늘 남은 통화 초(S2-2부터 항상 숫자). 타입은 이전 단계와 맞추려고 null을 남겨 둔다. */
  usage_remaining_sec: number | null;
  consent_required: boolean;
  curriculum_done: boolean;
}

export interface MetricsResponse {
  from: KstDate;
  to: KstDate;
  rows: Array<{ metric: string; value: number | null; numerator: number; denominator: number }>;
}

/** 응답에 싣는 토픽 미리보기(내부 uid·topic_id·change_id 없음). */
export interface TopicPreview {
  title_en: string;
  goal_en: string;
  key_phrases_en: string[];
}

/** 응답에 싣는 승인된 사용자 토픽 요약(CoachState용). */
export interface CustomTopicView {
  change_id: string;
  title_en: string;
  goal_en: string;
  key_phrases_en: string[];
  lesson_number: number;
  revertable: boolean;
}

/** 응답에 싣는 PlanChange(E-06). 시각은 ISO 8601, 내부 식별자(uid)는 싣지 않는다. */
export interface PlanChangeView {
  change_id: string;
  curriculum_id: CurriculumId;
  intent: PlanIntent;
  status: PlanChange['status'];
  before: Partial<Pick<PlanChange['before'], 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call'>>;
  after: Partial<Pick<PlanChange['after'], 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call'>>;
  topic?: TopicPreview | null;
  summary_ko: string;
  coach_session_id: string;
  proposed_at: string;
  decided_at: string | null;
  reverted_at: string | null;
}

/** 응답에 싣는 CoachMemory(E-07). */
export interface CoachMemoryView {
  memory_id: string;
  kind: CoachMemory['kind'];
  content: string;
  created_at: string;
}

/** 응답에 싣는 Plan 요약(API-32·34). 다음 수업 위치는 저장하지 않고 계산한 값이다(0부터, 화면은 +1). */
export interface CoachPlanView {
  curriculum_id: CurriculumId;
  next_lesson_index: number;
  lessons_per_call: 1 | 2 | 3;
  curriculum_done: boolean;
}

/**
 * API-36 응답(§3.4 CoachState). 카드·기억은 응답용 뷰(ISO 시각)로 싣는다.
 * `greeting`은 S5b-1이 더한 필드다: 2일 결석 배너(`absent_2d`)와 일요일 주간 리뷰 톤(`sunday_review`)으로 코치가 먼저 말을 건다.
 */
export interface CoachState {
  open_cards: PlanChangeView[];
  memories: CoachMemoryView[];
  custom_topics?: CustomTopicView[];
  banner: { kind: 'none' | 'list_completed' | 'pending_card'; text_ko: string };
  greeting: { kind: 'none' | 'absent_2d' | 'sunday_review'; text_ko: string };
}

/** API-31 응답의 카드. 제안 카드는 승인·거절 버튼, 안내 카드는 데이터 변경 없음, 되돌리기 카드는 API-34 버튼. */
export type CoachCard =
  | { kind: 'proposal'; change: PlanChangeView; topic?: TopicPreview | null }
  | { kind: 'info'; title_ko: string; lines_ko: string[] }
  | { kind: 'undo'; change_id: string; text_ko: string };

/** API-31 응답. */
export interface CoachChatResponse {
  coach_session_id: string;
  reply: string;
  card?: CoachCard;
}

/** API-32·34 응답. */
export interface CoachPlanResponse {
  plan: CoachPlanView;
}

export interface InternalStatus {
  date: KstDate;
  maintenance: boolean;
  last_internal_run_at: string | null;
  lectures: { targets: number; pending: number; generating: number; ready: number; failed: number; playable: number };
  preflight: { ok: number; fail: number };
  deliveries: { delivered: number; skipped_no_subscription: number; not_delivered: number; not_playable: number };
  reviews: { unreviewed: number; stuck_live: number };
}

/**
 * API-51 `GET /internal/summary?date=&kind=` 응답(S5-3). 기본은 real 계정만이다.
 * `calls`: 그날 시작해 연결까지 간 통화 수(`live`·`ended`·`ended_interrupted`·`reviewed`, 시작일 귀속).
 * `cap_429_count`: 그날 개인 상한 429 건수 합(경보 문서는 만들지 않는다). `no_subscription_count`: 구독이 없어 발송을 건너뛴 강의 수.
 * `retrieval_missed_count`: 유도되지 않은 인출 대상이 있었던 통화 수. `cost_usd`: 그날 원가(통화 + 강의 + 코치).
 */
export interface InternalSummary {
  date: KstDate;
  kind: AccountKind;
  calls: number;
  cap_429_count: number;
  no_subscription_count: number;
  retrieval_missed_count: number;
  cost_usd: number;
}

/** API-09 응답(S5-2). `cache_key`는 계산된 과 위치·Plan 기준점·속도·완료 수·인출 대상 해시로 만든 sha256 hex다. */
export interface PrepareCallResponse {
  instruction_tokens: number;
  cache_key: string;
}

/** API-12 응답. 120초 안에 복기까지 끝나면 `reviewed`, 아니면 `pending`(`reviews/run`이 마무리). */
export interface EndCallResponse {
  review: 'reviewed' | 'pending';
}

/** API-14 응답의 통화 요약. 내부 식별자(uid)·원가·지시서 해시는 싣지 않는다. 시각은 ISO 8601. */
export interface CallDetailSession {
  call_id: string;
  curriculum_id: CurriculumId;
  status: string;
  end_reason: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number | null;
  qualified: boolean | null;
  user_turns: number | null;
}

export interface CallDetailTranscript {
  source: 'verbatim_stt' | 'live_fallback';
  turns: Array<{
    seq: number;
    speaker: 'user' | 'ai' | 'system_nudge';
    source: 'verbatim_stt' | 'live_output' | 'server';
    text: string;
    offset_ms: number;
    pause_ms: number;
  }>;
}

export interface CallDetailRecording {
  upload_status: 'upload_pending' | 'verified' | 'upload_failed';
  /** 지금 재생할 수 있는가(검증됨 + 파일이 있음 + 만료 전). */
  playable: boolean;
  tracks: 'mixed' | 'user_only';
  duration_sec: number;
  expires_at: string | null;
}

/** API-14 응답. 복기 전이면 `transcript`가 null, 녹음 전이면 `recording`이 null. */
export interface CallDetailResponse {
  session: CallDetailSession;
  transcript: CallDetailTranscript | null;
  recording: CallDetailRecording | null;
}

/** API-16 목록·API-17 응답의 실수 한 건. 내부 식별자(uid)와 상태 이력(`recent_events`)은 싣지 않는다. 시각은 ISO 8601. */
export interface MistakeView {
  mistake_id: string;
  category: 'grammar' | 'blocked' | 'korean_fallback' | 'too_simple';
  user_phrase: string;
  natural_phrase: string;
  reason_ko: string;
  origin: 'normal_call' | 'interrupted';
  status: 'due_lecture' | 'due_call' | 'graduated' | 'dismissed';
  unaided_retry: boolean;
  repeat_count: number;
  source_call_id: string;
  last_tested_at: string | null;
  last_recurred_at: string | null;
  graduated_at: string | null;
  last_lecture_date: KstDate | null;
  created_at: string;
  updated_at: string;
}

/** API-16 응답. 최근에 만든 것부터. */
export interface MistakesResponse {
  mistakes: MistakeView[];
}

/** API-17 응답. */
export interface MistakeResponse {
  mistake: MistakeView;
}

/** API-19 표준 JSON 내보내기. 실수 전체(제외한 것 포함)와 상태 이력. */
export interface MistakesExport {
  format: 'onecall.mistakes.v1';
  exported_at: string;
  mistakes: Array<
    MistakeView & {
      recent_events: Array<{ at: string; call_id: string | null; from: MistakeView['status'] | null; to: MistakeView['status']; trigger: string }>;
    }
  >;
}

/** API-20 응답의 물어본 표현 한 건. */
export interface AskedPhraseView {
  id: string;
  korean_text: string;
  english_phrase: string;
  call_id: string;
  created_at: string;
}

/** API-20 응답. 최근 것부터. */
export interface AskedPhrasesResponse {
  asked_phrases: AskedPhraseView[];
}

// API-24 POST /api/lectures/:date/regenerate (S4-1)
export interface LectureRegenerateResponse {
  /** 200 ready, 202 generating. 동기 실행이 failed로 끝나면 이 본문 대신 503 INTERNAL 표준 오류. */
  status: 'ready' | 'generating';
}

// API-22 GET /api/lectures/:date (S4-3)
/**
 * 강의가 없으면 `none`(잡도 없음·실패) 또는 `pending`(잡이 대기·생성 중)만. 강의가 있으면 `ready`, 재생성 중이면 `generating`(옛 본은 그대로 재생).
 * 드라이브 파일 ID·경로·토큰은 싣지 않는다. 재생은 `GET /api/lectures/:date/audio`(세션 쿠키 프록시)만.
 */
export type LectureViewStatus = 'none' | 'pending' | 'generating' | 'ready';
export interface LectureQuizItemView {
  prompt_ko: string;
  expected_phrase: string;
}
export interface LectureViewResponse {
  status: LectureViewStatus;
  playable: boolean;
  /** 강의가 있을 때만. 파일이 만료돼도 대본은 남는다. */
  script_text?: string;
  quiz_items: LectureQuizItemView[];
  /** 강의가 없으면 0. */
  version_no: number;
}

/** API-25~28 열람 이벤트 4종. */
export type LectureEventKind = 'open' | 'play' | 'complete' | 'download';
