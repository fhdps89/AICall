import type { CallDetailResponse, EndCallResponse } from '../../../shared/types/api.js';

// 브라우저 쪽 통화 백업(S3-1). 보낸 사용자 프레임(16kHz PCM)을 `call_id + seq`로 IndexedDB에 쌓아 두었다가,
// 통화가 끝난 뒤 1MB 이하 묶음으로 API-13에 올린다. 서버가 이미 가진 seq는 서버가 알아서 건너뛴다.
// 백업은 "복기 완료(reviewed) + 녹음 검증(verified)"을 서버에서 확인한 뒤에만 지운다. 전사 본문은 저장·기록하지 않는다.

export const MAX_BATCH_BYTES = 1024 * 1024;

export interface BackupFrame {
  seq: number;
  pcm: Uint8Array;
}

export interface FrameStore {
  put(callId: string, seq: number, pcm: Uint8Array): Promise<void>;
  list(callId: string): Promise<BackupFrame[]>;
  clear(callId: string): Promise<void>;
}

export interface BackupBatch {
  seq: number;
  frameBytes: number;
  body: Uint8Array;
}

/** seq가 이어지고 프레임 크기가 같은 프레임끼리 묶는다(묶음당 `maxBytes` 이하). 끊긴 seq나 크기 변화는 새 묶음. */
export function planBatches(frames: readonly BackupFrame[], maxBytes: number = MAX_BATCH_BYTES): BackupBatch[] {
  const sorted = [...frames].sort((a, b) => a.seq - b.seq);
  const batches: BackupBatch[] = [];
  let current: BackupFrame[] = [];
  let bytes = 0;
  const flush = (): void => {
    const first = current[0];
    if (first === undefined) return;
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const frame of current) {
      body.set(frame.pcm, offset);
      offset += frame.pcm.length;
    }
    batches.push({ seq: first.seq, frameBytes: first.pcm.length, body });
    current = [];
    bytes = 0;
  };
  for (const frame of sorted) {
    const last = current[current.length - 1];
    const continues = last !== undefined && frame.seq === last.seq + 1 && frame.pcm.length === last.pcm.length;
    if (frame.pcm.length === 0 || frame.pcm.length > maxBytes) {
      flush();
      continue;
    }
    if (!continues || bytes + frame.pcm.length > maxBytes) flush();
    current.push(frame);
    bytes += frame.pcm.length;
  }
  flush();
  return batches;
}

/** 서버가 복기를 끝내고 녹음도 검증했을 때만 백업을 지워도 된다. */
export function shouldClearBackup(detail: Pick<CallDetailResponse, 'session' | 'recording'> | null): boolean {
  if (detail === null) return false;
  return detail.session.status === 'reviewed' && detail.recording?.upload_status === 'verified';
}

export interface BackupTransport {
  postChunk(callId: string, batch: BackupBatch): Promise<void>;
  endCall(callId: string): Promise<EndCallResponse>;
  getDetail(callId: string): Promise<CallDetailResponse>;
}

export interface FinalizeResult {
  uploaded: number;
  failed: number;
  review: EndCallResponse['review'] | 'unknown';
  cleared: boolean;
}

/**
 * 통화가 끝난 뒤: 백업을 올리고(API-13) → 종료 처리를 요청하고(API-12) → 서버 상태를 확인해(API-14) 조건이 맞으면 백업을 지운다.
 * 어느 단계가 실패해도 백업은 그대로 둔다(다음 기회에 다시 올릴 수 있다).
 */
export async function finalizeCall(callId: string, store: FrameStore, transport: BackupTransport): Promise<FinalizeResult> {
  const result: FinalizeResult = { uploaded: 0, failed: 0, review: 'unknown', cleared: false };
  const batches = planBatches(await store.list(callId).catch(() => []));
  for (const batch of batches) {
    try {
      await transport.postChunk(callId, batch);
      result.uploaded += 1;
    } catch {
      result.failed += 1;
    }
  }
  try {
    result.review = (await transport.endCall(callId)).review;
  } catch {
    return result;
  }
  try {
    if (result.failed === 0 && shouldClearBackup(await transport.getDetail(callId))) {
      await store.clear(callId);
      result.cleared = true;
    }
  } catch {
    // 확인하지 못하면 지우지 않는다.
  }
  return result;
}
