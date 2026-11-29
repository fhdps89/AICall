import { Modality } from '@google/genai';
import { LIVE_LANGUAGE_CODE, normalizeVoiceName } from '../src/config/voices.ts';
import { buildLiveContextWindowCompression } from '../src/config/liveCompression.ts';

export interface LiveConfigAttemptInput {
  voiceName?: unknown;
  systemInstruction: string;
  resumeHandle?: string | null;
}

export interface LiveConfigAttempt {
  desc: string;
  config: Record<string, unknown>;
  lock: string | null;
  /** True when this attempt sends contextWindowCompression (reported to the client in 'ready'). */
  contextCompression: boolean;
  /** True when this attempt asks the server to resume a session (a resume handle was sent); reported in 'ready' (CL-05). */
  resumed: boolean;
}

/**
 * 직접 연결(buildDirectSetup)과 동일한 구조의 speechConfig를 생성한다.
 * LIVE_LANGUAGE_CODE가 null이면 languageCode 키를 넣지 않는다.
 */
export function buildSpeechConfig(
  voiceName: unknown,
  languageCode: string | null = LIVE_LANGUAGE_CODE,
): Record<string, unknown> {
  const normalized = normalizeVoiceName(voiceName);
  const speechConfig: Record<string, unknown> = {
    voiceConfig: {
      prebuiltVoiceConfig: {
        voiceName: normalized,
      },
    },
  };
  if (languageCode) {
    speechConfig.languageCode = languageCode;
  }
  return speechConfig;
}

export const UPSTREAM_CLOSED_WS_CODE = 4001;
export const UPSTREAM_CLOSED_WS_REASON = 'upstream_closed';

export interface CloseableClientWs {
  readyState: number;
  close: (code?: number, reason?: string) => void;
}

export interface UpstreamClientWs extends CloseableClientWs {
  send?: (data: string) => void;
}

const WS_READY_STATE_OPEN = 1;

/**
 * 상류 Live 연결 시도 콜백이 현재 활성화된 시도의 소유인지 판정한다.
 * 아직 어떤 시도도 성립하지 않았거나(null) 다른 시도의 콜백이면 false.
 */
export function isActiveUpstreamAttempt(
  activeAttemptId: number | null | undefined,
  attemptId: number,
): boolean {
  return (
    typeof activeAttemptId === 'number' &&
    Number.isInteger(activeAttemptId) &&
    activeAttemptId > 0 &&
    activeAttemptId === attemptId
  );
}

/**
 * 상류 Live 세션이 오류·종료되었을 때 클라이언트 WS가 아직 열려 있으면 4001로 닫아 재연결을 유도한다.
 * 이미 닫혔거나 닫히는 중이면 아무것도 하지 않는다.
 */
export function closeClientOnUpstreamEnd(
  clientWs: CloseableClientWs | null | undefined,
  isConnected = true,
): boolean {
  if (!isConnected || !clientWs) return false;
  if (clientWs.readyState !== WS_READY_STATE_OPEN) return false;
  try {
    clientWs.close(UPSTREAM_CLOSED_WS_CODE, UPSTREAM_CLOSED_WS_REASON);
    return true;
  } catch {
    return false;
  }
}

export interface FinishUpstreamAttemptInput {
  activeAttemptId: number | null | undefined;
  attemptId: number;
  sessionEstablished: boolean;
  isConnected: boolean;
  clientWs: UpstreamClientWs | null | undefined;
  payload: Record<string, string>;
}

export interface FinishUpstreamAttemptResult {
  handled: boolean;
  isConnected: boolean;
}

/**
 * 현재 활성 시도의 상류 종료/오류만 처리한다.
 * 타임아웃 뒤 늦게 닫힌 이전 시도의 콜백은 무시해 활성 세션과 클라이언트 WS를 보존한다.
 */
export function finishUpstreamAttempt({
  activeAttemptId,
  attemptId,
  sessionEstablished,
  isConnected,
  clientWs,
  payload,
}: FinishUpstreamAttemptInput): FinishUpstreamAttemptResult {
  if (!isActiveUpstreamAttempt(activeAttemptId, attemptId)) {
    return { handled: false, isConnected };
  }
  if (isConnected && clientWs && clientWs.readyState === WS_READY_STATE_OPEN && typeof clientWs.send === 'function') {
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {
      // ignore
    }
  }
  let nextIsConnected = isConnected;
  if (sessionEstablished && closeClientOnUpstreamEnd(clientWs, isConnected)) {
    nextIsConnected = false;
  }
  return { handled: true, isConnected: nextIsConnected };
}

/**
 * 서버 중계(/api/gemini/live)에서 순차 시도할 Live 세션 설정 목록을 만든다.
 */
export function buildLiveConfigAttempts({
  voiceName,
  systemInstruction,
  resumeHandle,
}: LiveConfigAttemptInput): LiveConfigAttempt[] {
  const resumed = Boolean(resumeHandle);
  return [
    {
      desc: 'gemini-3.8-live with session resumption & context compression',
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        sessionResumption: {
          handle: resumeHandle || undefined,
        },
        contextWindowCompression: buildLiveContextWindowCompression(),
        speechConfig: buildSpeechConfig(voiceName),
        systemInstruction,
      },
      lock: LIVE_LANGUAGE_CODE,
      contextCompression: true,
      resumed,
    },
    {
      // Without compression, but still resumable: the plain fallback must not turn a resume into a silent fresh
      // session, and a session opened here still hands out new resume handles for the next reconnect (CL-05).
      desc: 'gemini-3.8-live standard audio session (session resumption)',
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        sessionResumption: {
          handle: resumeHandle || undefined,
        },
        speechConfig: buildSpeechConfig(voiceName),
        systemInstruction,
      },
      lock: LIVE_LANGUAGE_CODE,
      contextCompression: false,
      resumed,
    },
  ];
}
