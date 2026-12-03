import type { AuthAdapter } from '../adapters/auth.js';
import type { Clock } from '../adapters/clock.js';
import type { DriveStore } from '../adapters/drive/types.js';
import type { Llm } from '../adapters/llm.js';
import type { LiveEngine } from '../adapters/liveEngine.js';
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
  /** 오류 로그를 가로채는 테스트용 출력. */
  sink?: LogOptions['sink'];
}

export interface CallEngineDeps {
  llm: Pick<Llm, 'countTokens'>;
  createLiveEngine: () => LiveEngine;
  /** `CallSession.engine_name`(모델 이름은 `adapters/models.ts`만 안다). */
  engineName: string;
}
