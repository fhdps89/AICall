/**
 * Abstract Provider Interfaces (Part B-1 & B-2)
 * UI and Feature components call these interfaces rather than concrete vendor implementations.
 */

import type { LiveUsageTotals } from "./liveUsage";
import type { CallCorrection } from "../call/correctionMemo";

export type LiveCommand = "Done" | "Feedback" | "Model answer" | "Pause" | "Slow";

export interface LiveTranscriptItem {
  role: "user" | "model";
  text: string;
  timestamp: number;
}

export interface LiveSessionOptions {
  sessionId: string;
  systemPrompt: string;
  onAudioData: (pcmBuffer: ArrayBuffer) => void;
  onTranscript: (text: string, isUser: boolean) => void;
  onStatusChange: (
    status: "connecting" | "connected" | "reconnecting" | "closed" | "error",
    message?: string
  ) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  resumeToken?: string;
  /**
   * 같은 통화 화면에서의 「다시 시도」 재연결(CL-02). true 이면 resumeToken 없이도 토큰 누적기·
   * 튜터 발화 여부·kickoff 횟수·교정 메모를 초기화하지 않는다(새 통화는 생략/false).
   */
  sameCall?: boolean;
  voiceName?: string;
  /** Track type of the lesson ("opic", "philly", ...); picks the wording of the control buttons (CL-16). */
  goalType?: string;
  /** First-turn text naming today's lesson (buildCallKickoffPrompt); CALL_KICKOFF_PROMPT when absent. */
  kickoffPrompt?: string;
  onMediaStreamReady?: (stream: MediaStream) => void;
  /** Mic failed; the session stays connected. Show guidance only. */
  onMicWarning?: (message: string) => void;
  /** Skip microphone capture (text-only fallback mode; tutor audio still plays). */
  skipMic?: boolean;
  onTranscriptLogged?: (item: LiveTranscriptItem, allTranscripts: LiveTranscriptItem[]) => void;
  /** Failed reconnect rounds since the last good connection (0 = connected again). The call screen offers 「끝내고 복기」 after a few (CL-13). */
  onReconnectRound?: (failedRounds: number) => void;
}

export interface LiveProvider {
  name: string;
  connect(options: LiveSessionOptions): Promise<void>;
  sendAudioChunk(pcm16kChunk: ArrayBuffer): void;
  sendTextPrompt(prompt: string): boolean;
  appendUserText(text: string): void;
  sendControlCommand(command: LiveCommand): void;
  getLiveTranscript(): LiveTranscriptItem[];
  getResumeToken(): string | null;
  /** 마이크 배너 「다시 시도」: Live 연결·누적값은 두고 마이크 캡처만 다시 연다(CL-02). 지원하지 않으면 없음. */
  retryMic?(): Promise<boolean>;
  getMediaStream(): MediaStream | null;
  getConnectionStats(): { connectionPath: "direct" | "proxy"; directFailCount: number };
  getLiveUsage?(): LiveUsageTotals;
  finalizeLiveUsage?(): LiveUsageTotals;
  /** Largest single-turn promptTokenCount this call (Live engine only). */
  getLivePeakPromptTokens?(): number;
  /** Whether this call's Live connection(s) used contextWindowCompression. */
  getLiveContextCompression?(): "on" | "off" | "unknown";
  getCorrectionMemoStats?(): { memoItems: number; memoInjects: number; memoChars: number };
  /** The in-call correction memo as it stands (X-10: saved on the session for the post-call review). */
  getCorrectionMemo?(): CallCorrection[];
  disconnect(): Promise<void>;
}

export interface SttTranscriptionOptions {
  audioBlob: Blob | ArrayBuffer;
  language?: string;
  verbatim?: boolean;
}

export interface SttResult {
  text: string;
  confidence?: number;
  engine: string;
  durationSec?: number;
}

export interface SttProvider {
  name: string;
  transcribe(options: SttTranscriptionOptions): Promise<SttResult>;
}

export interface LlmGenerateOptions {
  prompt: string;
  systemInstruction?: string;
  responseSchema?: Record<string, unknown>;
  temperature?: number;
}

export interface LlmResult<T = string> {
  content: T;
  rawResponse?: string;
  tokensUsed?: {
    prompt: number;
    completion: number;
    total: number;
  };
}

export interface LlmProvider {
  name: string;
  generateText(options: LlmGenerateOptions): Promise<LlmResult<string>>;
  generateJson<T>(options: LlmGenerateOptions): Promise<LlmResult<T>>;
}

export interface TtsSynthesisOptions {
  text: string;
  speakerA?: string;
  speakerB?: string;
  isDialogue?: boolean;
}

export interface TtsResult {
  audioBuffer: ArrayBuffer;
  durationSec?: number;
  engine: string;
}

export interface TtsProvider {
  name: string;
  synthesize(options: TtsSynthesisOptions): Promise<TtsResult>;
}
