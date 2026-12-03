import type { EndReason } from './entities.js';

// API-11 프레임
// Client -> Server: 텍스트 {type:'init', call_id} 1회, 이후 바이너리 [4B uint32BE seq + 16kHz 16-bit mono PCM].
export type ClientWsEvent =
  | { type: 'ready' }
  | { type: 'audio'; seq: number }
  | { type: 'resuming' }
  | { type: 'resumed' }
  | { type: 'remaining_sec'; value: number }
  | { type: 'ended'; end_reason: EndReason };
// remaining_sec: 상한 남은 초를 30초마다 보낸다 (v1.1 복구)
// live_transcript·usage 이벤트는 클라이언트로 보내지 않는다 (v1.1 복구)
