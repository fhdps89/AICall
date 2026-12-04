import type { AccountKind, CurriculumId, KstDate, OpsAlertCode, Ts, Ulid } from './common.js';

// E-01 accounts/{uid}
export interface Account {
  uid: string;
  kind: AccountKind;
  email: string;
  created_at: Ts;
  timezone: string; // 표시 전용. 도메인 날짜 계산 금지
  recording_consent_at: Ts | null;
  recording_consent_version: string | null;
  active_curriculum: CurriculumId;
  active_curriculum_changed_at: Ts;
  last_seen_date: KstDate; // 하루 1회만 갱신. 가입 당일 값
  status: 'active' | 'disabled';
}

// E-02 beta_invites/{email_lower}
export interface BetaInvite {
  email_lower: string;
  created_at: Ts;
}

// E-03 accounts/{uid}/push_subs/{sha256(endpoint)}
export interface PushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  ua: string;
  created_at: Ts;
  last_ok_at: Ts | null;
  status: 'active' | 'gone';
}

// E-04 accounts/{uid}/progress/{curriculum_id}
export interface Progress {
  uid: string;
  curriculum_id: CurriculumId;
  completed_calls: number;
  completed_lesson_count: number;
  last_normal_call_at: Ts | null;
  updated_at: Ts;
}

// E-05 accounts/{uid}/plan/{curriculum_id}
/** 요일 키(현행 planValidation.ts DAY_KEYS 계승). */
export type DayKey = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
/**
 * 요일 패턴(S5b-1 확정). 현행 `weeklyPattern`(요일 → 트랙 id 배열)을 단일 목록 Plan에 맞춰 요일 → 수업 여부로 줄였다.
 * 일곱 요일 키가 모두 있어야 한다. Plan 값이 null이면 미설정(매일 수업으로 본다).
 */
export type WeeklyPattern = Record<DayKey, boolean>;
export interface CustomTopic {
  topic_id: Ulid;
  title_en: string;
  goal_en: string;
  key_phrases_en: string[]; // 1~5개 [제안치]
  insert_after_index: number; // 승인 순간 다음 수업 위치 바로 앞
  change_id: Ulid;
  added_at: Ts;
}
export interface Plan {
  uid: string;
  curriculum_id: CurriculumId;
  anchor_lesson_index: number; // 기본 0
  anchor_completed_calls: number; // 기본 0
  lessons_per_call: 1 | 2 | 3; // 기본 1
  weekly_pattern: WeeklyPattern | null; // S5b-1 확정: 요일 → 수업 여부, null = 미설정(매일)
  minutes_per_day: number | null; // 5..10
  lesson_time: string | null; // 표시 전용, 발송 시각에 영향 없음
  custom_topics: CustomTopic[]; // 기본 []. 활성 목록당 최대 3개 (TG 4512 6-2)
  updated_at: Ts;
}

// E-06 accounts/{uid}/plan_changes/{change_id}
export type PlanIntent = 'postpone' | 'pull_forward' | 'set_lesson' | 'set_pace' | 'undo' | 'add_topic';
export interface PlanChange {
  change_id: Ulid;
  uid: string;
  curriculum_id: CurriculumId;
  intent: PlanIntent;
  status: 'proposed' | 'approved' | 'rejected' | 'reverted';
  before: Partial<Plan>;
  after: Partial<Plan>;
  summary_ko: string;
  coach_session_id: string;
  proposed_at: Ts;
  decided_at: Ts | null;
  reverted_at: Ts | null;
}

// E-07 accounts/{uid}/coach_memories/{memory_id}
export interface CoachMemory {
  memory_id: Ulid;
  uid: string;
  kind: 'constraint' | 'preference' | 'weakness';
  content: string;
  created_at: Ts;
}

// E-08 accounts/{uid}/coach_messages/{message_id}
export interface CoachMessage {
  message_id: Ulid;
  uid: string;
  coach_session_id: string;
  role: 'user' | 'coach';
  text: string;
  change_id: Ulid | null;
  created_at: Ts;
}

// E-09 accounts/{uid}/calls/{call_id}
export type CallStatus = 'created' | 'connecting' | 'live' | 'ended' | 'ended_interrupted' | 'failed' | 'reviewed';
export type EndReason =
  | 'user_hangup'
  | 'limit_reached'
  | 'network_drop'
  | 'server_restart'
  | 'engine_error'
  | 'instruction_missing'
  | 'reconnect_exhausted';
export type RetrievalOutcome = 'self_correct' | 'hinted_correct' | 'failed' | 'not_elicited';
export interface RetrievalResult {
  mistake_id: string;
  stage: 1 | 2 | null;
  outcome: RetrievalOutcome;
  evidence: string;
}
export interface CallSession {
  call_id: Ulid;
  uid: string;
  account_kind: AccountKind;
  curriculum_id: CurriculumId;
  engine_name: string;
  instruction_hash: string;
  instruction_tokens: number;
  status: CallStatus;
  end_reason: EndReason | null;
  started_at: Ts;
  ended_at: Ts | null;
  last_heartbeat_at: Ts | null;
  duration_sec: number | null;
  t_first_audio_ms: number | null;
  retrieval_targets: string[];
  live_cost_usd: number;
  qualified: boolean | null;
  user_turns: number | null;
  retrieval_missed: boolean;
  retrieval_results: RetrievalResult[];
  review_cost_usd: number | null;
  cost_usd: number | null;
  created_at: Ts;
}

// E-10 accounts/{uid}/calls/{call_id}/transcript/main
export type TurnSpeaker = 'user' | 'ai' | 'system_nudge';
export type TurnSource = 'verbatim_stt' | 'live_output' | 'server';
export interface TranscriptTurn {
  seq: number;
  speaker: TurnSpeaker;
  source: TurnSource;
  text: string;
  offset_ms: number;
  pause_ms: number;
}
export interface Transcript {
  call_id: Ulid;
  source: 'verbatim_stt' | 'live_fallback';
  turns: TranscriptTurn[];
  created_at: Ts;
}

// E-11 accounts/{uid}/asked_phrases/{id}
export interface AskedPhrase {
  id: Ulid; // [보완 확정안] 문서 ID(ULID)와 동일
  korean_text: string;
  english_phrase: string;
  call_id: Ulid;
  created_at: Ts;
}

// E-12 accounts/{uid}/calls/{call_id}/recording/main
export interface CallRecording {
  call_id: Ulid;
  audio_mime: 'audio/mpeg';
  audio_bitrate_kbps: 192;
  audio_sample_rate_hz: 44100;
  audio_bytes: number;
  audio_sha256: string;
  duration_sec: number;
  tracks: 'mixed' | 'user_only'; // TG 4512 9-2
  upload_status: 'upload_pending' | 'verified' | 'upload_failed'; // [보완 확정안] 'upload_failed' 종단 상태 (찬식님 확인 대기)
  upload_attempts: number;
  next_retry_at: Ts | null;
  drive_file_id: string | null;
  drive_path: string | null;
  drive_uploaded_at: Ts | null;
  expires_at: Ts | null;
  created_at: Ts;
}

// E-13 accounts/{uid}/mistakes/{mistake_id}
export type MistakeCategory = 'grammar' | 'blocked' | 'korean_fallback' | 'too_simple';
export type MistakeStatus = 'due_lecture' | 'due_call' | 'graduated' | 'dismissed';
export type MistakeEventTrigger = // [보완 확정안] 닫힌 트리거 열거형
  | 'review_new'
  | 'review_repeat'
  | 'review_promote'
  | 'lecture_ready'
  | 'retrieval_stage1_pass'
  | 'retrieval_stage2_hint'
  | 'retrieval_fail'
  | 'user_dismiss'
  | 'user_edit';
export interface MistakeEvent {
  at: Ts;
  call_id: Ulid | null;
  from: MistakeStatus | null;
  to: MistakeStatus;
  trigger: MistakeEventTrigger;
}
export interface Mistake {
  mistake_id: Ulid;
  uid: string;
  category: MistakeCategory;
  user_phrase: string;
  natural_phrase: string;
  reason_ko: string;
  origin: 'normal_call' | 'interrupted';
  status: MistakeStatus;
  unaided_retry: boolean;
  repeat_count: number;
  source_call_id: Ulid;
  last_tested_call_id: Ulid | null;
  last_tested_at: Ts | null;
  last_recurred_at: Ts | null;
  graduated_at: Ts | null;
  last_lecture_date: KstDate | null;
  recent_events: MistakeEvent[]; // 최대 최근 20건 유지
  created_at: Ts;
  updated_at: Ts;
}

// E-14 accounts/{uid}/lectures/{date_yyyy_mm_dd}
export interface QuizItem {
  mistake_id: string;
  prompt_ko: string;
  expected_phrase: string;
}
export interface DailyLecture {
  lecture_id: string;
  uid: string;
  date: KstDate;
  version_no: number;
  mistake_ids: string[];
  script_text: string;
  audio_mime: 'audio/mpeg';
  audio_bitrate_kbps: 192;
  audio_sample_rate_hz: 44100;
  audio_bytes: number;
  audio_sha256: string;
  audio_duration_sec: number;
  drive_file_id: string | null;
  drive_path: string | null;
  drive_uploaded_at: Ts | null;
  drive_verified_at: Ts | null;
  expires_at: Ts | null;
  playable: boolean;
  quiz_items: QuizItem[];
  delivered_at: Ts | null;
  delivered_channel: 'web_push' | 'app_push' | null;
  delivery_skipped: 'no_subscription' | null;
  opened_at: Ts | null;
  played_at: Ts | null;
  completed_at: Ts | null;
  downloaded_at: Ts | null;
  created_at: Ts;
}

// E-15 media_audit/{audit_id}
export interface MediaAudit {
  audit_id: Ulid;
  at: Ts;
  uid: string;
  kind: 'lecture' | 'recording';
  action: 'upload' | 'verify' | 'delete' | 'expire' | 'download_fail' | 'preflight';
  path: string;
  drive_file_id: string | null;
  actor: 'system' | string;
  result: 'ok' | 'fail';
  error: string | null;
  bytes: number | null;
}

// E-16 lecture_jobs/{uid}_{date_yyyy_mm_dd}
export interface LectureJob {
  job_id: string;
  uid: string;
  date: KstDate;
  mistake_ids: string[];
  status: 'pending' | 'generating' | 'ready' | 'failed';
  trigger: 'auto' | 'manual_regen';
  attempt_no: 1 | 2;
  stage: 'script' | 'quiz' | 'tts' | 'done';
  lease_until: Ts | null;
  lease_epoch: number;
  script_text: string | null;
  quiz_items: QuizItem[];
  stage_attempts: number;
  upload_attempts: number;
  next_retry_at: Ts | null;
  last_error: string | null;
  cost_usd: number;
  updated_at: Ts;
}

// E-17 system_state/main
export interface SystemState {
  last_internal_run_at: Ts | null;
  maintenance: boolean;
  updated_at: Ts;
}

// E-18 system_state/drive
export interface DriveState {
  root_id: string;
  lectures_id: string;
  recordings_id: string;
  user_folders: Record<string, { lectures_id: string; recordings_id: string }>;
  updated_at: Ts;
}

// E-19 usage_daily/{uid}_{YYYY-MM-DD}
export interface UsageDaily {
  uid: string;
  date: KstDate;
  account_kind: AccountKind;
  call_sec_used: number;
  call_sec_refunded: number;
  call_starts: number;
  lecture_success: number;
  tts_sec_success: number;
  tts_sec_failed: number;
  coach_msgs: number;
  coach_cost_usd: number;
  cap_429_count: number; // [보완 확정안] API-51 일일 요약용, 소유 모듈 미정 (찬식님 확인 대기)
  updated_at: Ts;
}

// E-20 ops_alerts/{date}_{code} (test 계정은 {date}_TEST_{code})
export interface OpsAlert {
  date: KstDate;
  code: OpsAlertCode;
  account_kind: AccountKind;
  detail: string;
  created_at: Ts;
}

// 과 데이터 (curricula/{us_travel,opic}.json). index는 0부터 빈틈없이 증가, 화면 표시는 index + 1.
export type CurriculumFile = Array<{ index: number; title_en: string; goal_en: string; key_phrases_en: string[] }>;
