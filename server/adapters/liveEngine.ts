import type { AccountKind, CurriculumId, Ulid } from '../../shared/types/common.js';
import type { EndReason } from '../../shared/types/entities.js';

// §3.4 LiveEngine 인터페이스. 통화 한 건당 엔진 인스턴스 하나(start → onEvent → end).
export interface LiveSessionInfo {
  call_id: Ulid;
  account_kind: AccountKind;
  curriculum_id: CurriculumId;
  resume_handle?: string;
}
export interface BuiltInstruction {
  text: string;
  hash: string;
  tokens: number;
  kickoff_text: string;
}
export interface LiveUsageTotal {
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  audio_in_sec: number;
  audio_out_sec: number;
  compressions: number;
  peak_prompt: number;
  resumes: number;
}
export type LiveEvent =
  | { type: 'audio'; pcm24k: Uint8Array }
  | { type: 'live_transcript'; speaker: 'ai' | 'user'; text: string; offset_ms: number }
  | { type: 'usage'; prompt_token_count: number | null; total_tokens: number; compressions: number; peak_prompt: number }
  | { type: 'turn_complete'; offset_ms: number }
  | { type: 'resumed'; attempt: number }
  | { type: 'error'; code: 'engine_error' | 'instruction_missing' | 'reconnect_exhausted'; detail: string };
export interface LiveStreamHandle {
  sendAudio(pcm16k: Uint8Array, seq: number): void;
  injectText(turn: { kind: 'nudge' | 'wrap_up'; text: string }): Promise<void>; // [미확인] S0-3
}
export interface LiveEngine {
  start(session: LiveSessionInfo, instruction: BuiltInstruction): Promise<LiveStreamHandle>;
  onEvent(handler: (e: LiveEvent) => void): void;
  end(reason: EndReason): Promise<{ usage: LiveUsageTotal; end_reason: EndReason; cost_usd: number }>;
}
