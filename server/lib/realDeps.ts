import { createFirebaseAuth, defaultAuthClient } from '../adapters/auth/firebaseAuth.js';
import type { Clock } from '../adapters/clock.js';
import { createGoogleDriveStore } from '../adapters/drive/createDriveStore.js';
import { createGeminiLiveEngine } from '../adapters/live/geminiLive.js';
import { GeminiLlm } from '../adapters/llm/gemini.js';
import { modelIdForRole } from '../adapters/models.js';
import { createWebPushSender } from '../adapters/push/webPush.js';
import { GeminiStt } from '../adapters/stt/geminiTranscribe.js';
import { GeminiTts } from '../adapters/tts/geminiTts.js';
import type { DriveStore } from '../adapters/drive/types.js';
import type { AppDeps } from '../api/deps.js';
import { parseAllowedOrigins } from '../config/session.js';
import { parseMetricsAdminEmails, type EnvMap } from '../config/env.js';
import type { LogOptions } from '../logger.js';
import { AudioBufferStore } from '../modules/call/audioBuffer.js';
import { DriveAuthGuard } from '../modules/media/authGuard.js';
import { createAdminDb, initAdminFirestore, type Db } from './firestore.js';
import { createServerGoogleGenAI } from './genai.js';

/**
 * 운영 의존성(Firebase Admin Auth + Firestore, 내부 비밀)을 startServer 때 만든다. import 때는 호출되지 않는다.
 * Firebase 초기화는 첫 요청이 Firestore나 Auth를 쓸 때 한 번만 일어난다(지연 초기화).
 * 그래서 서비스 계정 JSON 형식 오류는 기동이 아니라 첫 요청에서 드러난다. 필수 비밀의 존재는 기동 때 이미 검사했다.
 * Firestore를 먼저 초기화한다(`ignoreUndefinedProperties` 설정이 앱을 만든 쪽에서만 걸리기 때문).
 */
export function createRealDeps(env: EnvMap, clock: Clock, sink?: LogOptions['sink'], drive?: DriveStore): AppDeps {
  const serviceAccountJson = env.FIREBASE_SERVICE_ACCOUNT_JSON ?? '';
  const internalSecret = env.ONCALL_V2_INTERNAL_SECRET ?? '';

  let inner: Db | undefined;
  const getInner = (): Db => {
    inner ??= createAdminDb(initAdminFirestore(serviceAccountJson));
    return inner;
  };

  const db: Db = {
    get: async (path) => getInner().get(path),
    countWhere: async (collectionPath, field, value) => getInner().countWhere(collectionPath, field, value),
    list: async (collectionPath, filter) => getInner().list(collectionPath, filter),
    create: async (path, data) => getInner().create(path, data),
    set: async (path, data) => getInner().set(path, data),
    update: async (path, patch) => getInner().update(path, patch),
    delete: async (path) => getInner().delete(path),
    runTransaction: async (fn) => getInner().runTransaction(fn),
  };

  const auth = createFirebaseAuth(() => {
    getInner();
    return defaultAuthClient();
  });

  // Gemini 클라이언트도 첫 통화 때 만든다(기동 때 네트워크·키 검사 없음). 키는 V2 전용 키를 먼저 본다.
  let ai: ReturnType<typeof createServerGoogleGenAI> | undefined;
  const getAi = (): ReturnType<typeof createServerGoogleGenAI> => {
    ai ??= createServerGoogleGenAI(env.ONCALL_V2_GEMINI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || undefined);
    return ai;
  };

  return {
    db,
    auth,
    clock,
    internalSecret,
    allowedOrigins: parseAllowedOrigins(env),
    // 지표 열람 허용 이메일(S3-3, 선택). 없으면 빈 목록이고 GET /api/metrics는 403이다.
    metricsAdminEmails: parseMetricsAdminEmails(env),
    // 드라이브 어댑터를 만들 때는 네트워크를 쓰지 않는다(첫 호출 때 토큰을 받는다). 비밀 3개의 존재는 새 서버 기동(server/index.ts)이 검사한다.
    drive: drive ?? createGoogleDriveStore(env, clock),
    driveGuard: new DriveAuthGuard(),
    // 서버 PCM 임시 버퍼(/tmp/onecall-pcm)와 VERBATIM STT(S3-1). STT 클라이언트도 첫 사용 때 만든다.
    audio: new AudioBufferStore(),
    stt: { transcribeVerbatim: (audio) => new GeminiStt(getAi()).transcribeVerbatim(audio) },
    // 복기 LLM(S3-2). 클라이언트는 첫 복기 때 만든다.
    reviewLlm: { generateJson: (req) => new GeminiLlm(getAi()).generateJson(req) },
    // S5b-1 코치: 제안·읽기 도구 4개만 주는 chatWithTools(쓰기 도구 없음).
    coach: { llm: { chatWithTools: (req) => new GeminiLlm(getAi()).chatWithTools(req) } },
    // S4-1 강의 엔진: 대본·퀴즈는 텍스트 모델(역할 lecture_script·lecture_quiz), 음성은 Gemini TTS(Flex 20초 → 일반).
    lecture: {
      llm: { generateJson: (req) => new GeminiLlm(getAi()).generateJson(req) },
      tts: { synthesize: (req, opts) => new GeminiTts(getAi()).synthesize(req, opts) },
    },
    // S5-1 웹 푸시: 표준 Web Push(VAPID). 키 3개의 존재는 새 서버 기동이 검사했다. 키 값은 로그에 쓰지 않는다.
    push: {
      sender: createWebPushSender({
        publicKey: env.ONCALL_V2_VAPID_PUBLIC_KEY?.trim() ?? '',
        privateKey: env.ONCALL_V2_VAPID_PRIVATE_KEY?.trim() ?? '',
        subject: env.ONCALL_V2_VAPID_SUBJECT?.trim() ?? '',
      }),
      vapidPublicKey: env.ONCALL_V2_VAPID_PUBLIC_KEY?.trim() ?? '',
    },
    call: {
      llm: { countTokens: (req) => new GeminiLlm(getAi()).countTokens(req) },
      createLiveEngine: () => createGeminiLiveEngine({ ai: getAi(), clock }),
      engineName: modelIdForRole('live'),
    },
    ...(env.ONCALL_V2_DRIVE_FOLDER_ID?.trim()
      ? { driveRootFolderId: env.ONCALL_V2_DRIVE_FOLDER_ID.trim() }
      : {}),
    ...(sink ? { sink } : {}),
  };
}
