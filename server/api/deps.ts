import type { AuthAdapter } from '../adapters/auth.js';
import type { Clock } from '../adapters/clock.js';
import type { DriveStore } from '../adapters/drive/types.js';
import type { Llm } from '../adapters/llm.js';
import type { PushSender } from '../adapters/pushSender.js';
import type { LiveEngine } from '../adapters/liveEngine.js';
import type { Stt } from '../adapters/stt.js';
import type { Tts } from '../adapters/tts.js';
import type { EncodeOptions } from '../lib/audio/encodeMp3.js';
import type { AudioBufferStore } from '../modules/call/audioBuffer.js';
import type { Db } from '../lib/firestore.js';
import type { DriveAuthGuard } from '../modules/media/authGuard.js';
import type { LogOptions } from '../logger.js';

/** 인증·계정 라우트와 내부 라우트가 쓰는 의존성. 실제 값은 startServer 때만 만든다(import 때는 만들지 않는다). */
export interface AppDeps {
  db: Db;
  auth: AuthAdapter;
  clock: Clock;
  /** `X-Internal-Secret` 기대값(ONCALL_V2_INTERNAL_SECRET). 로그·응답에 쓰지 않는다. */
  internalSecret: string;
  /** POST /api/session의 Origin 허용 목록(소문자 비교 없이 정확히 일치). */
  allowedOrigins: readonly string[];
  /**
   * `GET /api/metrics` 열람 허용 이메일(소문자, `ONCALL_V2_METRICS_ADMIN_EMAILS`, S3-3). 선택값이라 기동을 막지 않는다.
   * 없거나 비었으면 전원 403.
   */
  metricsAdminEmails?: readonly string[];
  /** 드라이브 어댑터(S1-4). 운영은 Google Drive, 테스트는 모의. 업로드·삭제·재생 프록시는 이 객체만 거친다. */
  drive: DriveStore;
  /** 드라이브 인증 거부 상태. 켜지면 업로드·재생 프록시가 `DRIVE_AUTH_FAILED`로 막히고 `media/run`의 쿼터 확인 성공 때 풀린다. */
  driveGuard: DriveAuthGuard;
  /** `media/run` 시간 예산(ms). 없으면 240초. 시험이 짧게 줄일 때만 준다. */
  mediaRunBudgetMs?: number;
  /** `ONCALL_V2_DRIVE_FOLDER_ID`(선택). `system_state/drive`가 비었을 때 루트 폴더의 시작값. 로그에 쓰지 않는다. */
  driveRootFolderId?: string;
  /** `reviews/run` 시간 예산(ms). 없으면 240초. 시험이 짧게 줄일 때만 준다. */
  reviewsRunBudgetMs?: number;
  /**
   * 통화 의존성(S2-2). 없으면 `POST /api/calls`가 503이고 WS 경로를 붙이지 않는다.
   * `createLiveEngine`은 통화 한 건당 새 엔진을 만든다(운영 Gemini Live, 시험 모의).
   */
  call?: CallEngineDeps;
  /**
   * 서버 PCM 임시 버퍼(S3-1). 없으면 통화 오디오를 기록하지 않고 API-12·13이 503이다.
   * 운영은 `/tmp/onecall-pcm`, 시험은 임시 폴더.
   */
  audio?: AudioBufferStore;
  /** VERBATIM STT(S3-1). 운영 Gemini 전사, 시험 모의. */
  stt?: Stt;
  /** 복기 LLM(S3-2, `generateJson(role='review')`). 운영 Gemini 텍스트 모델, 시험 모의. 없으면 실수 탐지를 하지 않는다. */
  reviewLlm?: Pick<Llm, 'generateJson'>;
  /**
   * 강의 엔진(S4-1). 없으면 API-24·API-40이 503 `MAINTENANCE`다.
   * 운영은 Gemini 텍스트(`lecture_script`·`lecture_quiz`) + Gemini TTS, 시험은 모의.
   */
  lecture?: LectureEngineDeps;
  /**
   * 웹 푸시(S5-1). 운영은 표준 Web Push(VAPID, `web-push`), 시험은 모의. 없으면 공개 키 조회(`GET /api/push/vapid-public-key`)와
   * `deliveries/run`이 503 `MAINTENANCE`다(API-29·30 구독 저장·해지는 어댑터와 무관하게 동작한다). 새 서버 기동은 VAPID 3개가 없으면 이미 거부한다.
   */
  push?: PushDeps;
  /**
   * LLM 강의 코치(S5b-1, `Llm.chatWithTools`). 운영은 Gemini 텍스트 모델, 시험은 모의. 없으면 `POST /api/coach/chat`이 503 `MAINTENANCE`다
   * (승인·거절·되돌리기·기억 삭제·상태 조회는 LLM과 무관하게 동작한다).
   */
  coach?: CoachDeps;
  /** `deliveries/run` 시간 예산(ms). 없으면 240초. 시험이 짧게 줄일 때만 준다. */
  deliveriesRunBudgetMs?: number;
  /** 종료 처리 시험용 조절값: 인코더 선택, 마감 대기, 동기 처리 예산(ms). */
  endTuning?: { encode?: EncodeOptions; graceWait?: (ms: number) => Promise<void>; syncBudgetMs?: number };
  /** 오류 로그를 가로채는 테스트용 출력. */
  sink?: LogOptions['sink'];
}

export interface CoachDeps {
  llm: Pick<Llm, 'chatWithTools'>;
}

export interface CallEngineDeps {
  llm: Pick<Llm, 'countTokens'>;
  createLiveEngine: () => LiveEngine;
  /** `CallSession.engine_name`(모델 이름은 `adapters/models.ts`만 안다). */
  engineName: string;
}

export interface LectureEngineDeps {
  llm: Pick<Llm, 'generateJson'>;
  tts: Tts;
  /** 업로드 전 최종 MP3 로컬 보관 폴더. 없으면 `/tmp/onecall-lecture`. */
  audioDir?: string;
  encode?: EncodeOptions;
  /** 업로드 전 크기 상한(기본 15MB). 시험이 낮출 때만 준다. */
  maxAudioBytes?: number;
  /** `lectures/run` 시간 예산(ms). 없으면 240초. */
  runBudgetMs?: number;
  /** API-24 동기 대기 예산(ms). 없으면 240초. */
  regenSyncBudgetMs?: number;
}

export interface PushDeps {
  sender: PushSender;
  /** VAPID 공개 키(`ONCALL_V2_VAPID_PUBLIC_KEY`). 비밀이 아니고 브라우저 구독(`applicationServerKey`)에 쓴다. 개인 키는 여기 두지 않는다. */
  vapidPublicKey: string;
}
