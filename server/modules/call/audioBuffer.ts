import fs from 'node:fs/promises';
import path from 'node:path';
import { isUlid } from '../../lib/ulid.js';

/**
 * 서버 PCM 임시 버퍼(S3-1, TG 4512 9-2, §3.5 알고리즘 3). 통화마다 폴더 하나(`/tmp/onecall-pcm/{call_id}/`):
 *   user.pcm + user.idx   사용자 16kHz PCM과 프레임별 `seq,recv_ms,bytes`(서버가 받은 시각, epoch ms)
 *   ai.pcm   + ai.idx     AI 24kHz PCM과 `recv_ms,bytes`
 *   live.jsonl            Live 전사(`ai`·`user`)와 주입한 서버 턴. 복기에서 AI 턴·폴백 전사로만 쓴다.
 *   meta.json             `started_at_ms`, `live_start_ms`
 *   chunks/{seq}-{frameBytes}.pcm   IndexedDB에서 올라온 조각(API-13). 같은 이름이면 덮어써서 멱등
 *   recording.mp3 / recording.json  인코딩해 둔 녹음(재시도용 캐시, 다시 인코딩하지 않는다)
 *   state.json            복기 커밋 재시도 상태
 * PCM을 먼저 붙이고 idx를 나중에 붙이므로, 쓰다가 죽어도 idx가 가리키는 바이트는 항상 PCM 안에 있다.
 * 메모리에는 오래 두지 않는다(쓰기 대기열만). 전사 본문은 로그에 쓰지 않는다.
 */

export const DEFAULT_PCM_DIR = '/tmp/onecall-pcm';
export const USER_SAMPLE_RATE_HZ = 16_000;
export const AI_SAMPLE_RATE_HZ = 24_000;
export const MAX_CHUNK_BYTES = 1024 * 1024;

export interface BufferMeta {
  started_at_ms: number;
  live_start_ms: number;
}

export interface UserFrame {
  seq: number;
  /** 서버가 받은 시각(epoch ms). IndexedDB 조각이면 null. */
  recvMs: number | null;
  pcm: Buffer;
}

export interface AiSegment {
  recvMs: number;
  pcm: Buffer;
}

export type LiveEntry =
  | { kind: 'live'; speaker: 'ai' | 'user'; text: string; offset_ms: number }
  | { kind: 'injected'; inject_kind: 'nudge' | 'wrap_up'; mistake_id: string | null; text: string; offset_ms: number };

export interface ReviewRetryState {
  attempts: number;
  next_retry_at_ms: number | null;
}

export interface RecordingCache {
  bytes: number;
  sha256: string;
  duration_sec: number;
  tracks: 'mixed' | 'user_only';
}

export interface LoadedMaterial {
  userFrames: UserFrame[];
  aiSegments: AiSegment[];
  live: LiveEntry[];
  meta: BufferMeta | null;
  /** 서버 버퍼(프록시가 받은 사용자 또는 AI 프레임)가 있었는가. */
  hasServerBuffer: boolean;
  /** 합쳐진 사용자 프레임 수와 그 중 IndexedDB에서 온 수. */
  chunkFrames: number;
}

function parseInt10(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  return Number.parseInt(value, 10);
}

/** 통화 하나의 버퍼 폴더. 쓰기는 직렬 대기열로 보낸다. */
/** 버퍼 폴더에 남기는 처리 중간 결과: STT 전사(`review.json`, S3-1)와 복기 LLM 결과(`review_llm.json`, S3-2). */
export type AuxName = 'review.json' | 'review_llm.json';

export class CallAudioBuffer {
  private tail: Promise<void> = Promise.resolve();
  private pendingChunks = 0;
  private chunkWaiters: Array<() => void> = [];
  private dirReady = false;

  constructor(
    readonly dir: string,
    readonly callId: string,
  ) {}

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.tail.then(task);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async ensureDir(): Promise<void> {
    if (!this.dirReady) {
      await fs.mkdir(path.join(this.dir, 'chunks'), { recursive: true });
      this.dirReady = true;
    }
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  /** 쓰기 대기열이 빌 때까지 기다린다. */
  async flush(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.tail;
      await current;
    } while (current !== this.tail);
  }

  /** 들어오고 있는 조각 쓰기가 모두 끝날 때까지(마감 3초 대기용). 쓰기 오류는 호출 쪽 요청이 처리하므로 여기서는 삼킨다. */
  waitForChunks(): Promise<void> {
    if (this.pendingChunks === 0) return this.flush();
    return new Promise<void>((resolve) => {
      this.chunkWaiters.push(resolve);
    }).then(() => this.flush());
  }

  writeMeta(meta: BufferMeta): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureDir();
      await fs.writeFile(this.file('meta.json'), JSON.stringify(meta));
    });
  }

  appendUser(seq: number, pcm16k: Uint8Array, recvMs: number): void {
    const data = Buffer.from(pcm16k);
    void this.enqueue(async () => {
      await this.ensureDir();
      await fs.appendFile(this.file('user.pcm'), data);
      await fs.appendFile(this.file('user.idx'), `${seq},${Math.round(recvMs)},${data.length}\n`);
    }).catch(() => undefined);
  }

  appendAi(pcm24k: Uint8Array, recvMs: number): void {
    const data = Buffer.from(pcm24k);
    void this.enqueue(async () => {
      await this.ensureDir();
      await fs.appendFile(this.file('ai.pcm'), data);
      await fs.appendFile(this.file('ai.idx'), `${Math.round(recvMs)},${data.length}\n`);
    }).catch(() => undefined);
  }

  appendLive(entry: LiveEntry): void {
    void this.enqueue(async () => {
      await this.ensureDir();
      await fs.appendFile(this.file('live.jsonl'), `${JSON.stringify(entry)}\n`);
    }).catch(() => undefined);
  }

  /**
   * API-13 조각 하나(연속한 프레임 묶음). `seq`는 첫 프레임 번호, `frameBytes`는 프레임 한 개 크기(없으면 조각 전체가 프레임 하나).
   * 같은 `seq`·크기는 덮어써서 두 번 와도 한 번만 남는다. 쓰기가 끝나야 resolve한다.
   */
  async writeChunk(seq: number, frameBytes: number, body: Buffer): Promise<void> {
    this.pendingChunks += 1;
    try {
      await this.enqueue(async () => {
        await this.ensureDir();
        const target = path.join(this.dir, 'chunks', `${seq}-${frameBytes}.pcm`);
        const temp = `${target}.tmp`;
        await fs.writeFile(temp, body);
        await fs.rename(temp, target);
      });
    } finally {
      this.pendingChunks -= 1;
      if (this.pendingChunks === 0) {
        for (const resolve of this.chunkWaiters.splice(0)) resolve();
      }
    }
  }

  private async readText(name: string): Promise<string> {
    try {
      return await fs.readFile(this.file(name), 'utf8');
    } catch {
      return '';
    }
  }

  private async readBuffer(name: string): Promise<Buffer> {
    try {
      return await fs.readFile(this.file(name));
    } catch {
      return Buffer.alloc(0);
    }
  }

  async readMeta(): Promise<BufferMeta | null> {
    const text = await this.readText('meta.json');
    if (text === '') return null;
    try {
      const value = JSON.parse(text) as Partial<BufferMeta>;
      if (typeof value.started_at_ms === 'number' && typeof value.live_start_ms === 'number') {
        return { started_at_ms: value.started_at_ms, live_start_ms: value.live_start_ms };
      }
    } catch {
      // 깨진 메타는 없는 것으로 본다.
    }
    return null;
  }

  /**
   * 서버 버퍼와 IndexedDB 조각을 `seq` 기준으로 중복 제거·순서 병합한다. 같은 `seq`는 서버 버퍼(받은 시각 있음)가 이기고,
   * 조각끼리는 먼저 온 것이 이긴다. 빈틈(없는 `seq`)은 그대로 둔다.
   */
  async load(): Promise<LoadedMaterial> {
    await this.flush();
    const userPcm = await this.readBuffer('user.pcm');
    const bySeq = new Map<number, UserFrame>();
    let serverUserFrames = 0;
    let offset = 0;
    for (const line of (await this.readText('user.idx')).split('\n')) {
      const [seqText, recvText, bytesText] = line.split(',');
      const seq = parseInt10(seqText);
      const recvMs = parseInt10(recvText);
      const bytes = parseInt10(bytesText);
      if (seq === null || recvMs === null || bytes === null) continue;
      if (offset + bytes > userPcm.length) break;
      const frame = { seq, recvMs, pcm: userPcm.subarray(offset, offset + bytes) };
      offset += bytes;
      serverUserFrames += 1;
      if (!bySeq.has(seq)) bySeq.set(seq, frame);
    }

    let chunkFrames = 0;
    const chunkNames: Array<{ seq: number; frameBytes: number; name: string }> = [];
    try {
      for (const name of await fs.readdir(path.join(this.dir, 'chunks'))) {
        const match = /^(\d+)-(\d+)\.pcm$/.exec(name);
        if (match) chunkNames.push({ seq: Number(match[1]), frameBytes: Number(match[2]), name });
      }
    } catch {
      // 조각 폴더가 없으면 조각 0개다.
    }
    chunkNames.sort((a, b) => a.seq - b.seq || a.frameBytes - b.frameBytes);
    for (const chunk of chunkNames) {
      const body = await fs.readFile(path.join(this.dir, 'chunks', chunk.name));
      const size = chunk.frameBytes > 0 ? chunk.frameBytes : body.length;
      for (let i = 0; i * size < body.length; i += 1) {
        const seq = chunk.seq + i;
        if (bySeq.has(seq)) continue;
        bySeq.set(seq, { seq, recvMs: null, pcm: body.subarray(i * size, Math.min(body.length, (i + 1) * size)) });
        chunkFrames += 1;
      }
    }
    const userFrames = [...bySeq.values()].sort((a, b) => a.seq - b.seq);

    const aiPcm = await this.readBuffer('ai.pcm');
    const aiSegments: AiSegment[] = [];
    let aiOffset = 0;
    for (const line of (await this.readText('ai.idx')).split('\n')) {
      const [recvText, bytesText] = line.split(',');
      const recvMs = parseInt10(recvText);
      const bytes = parseInt10(bytesText);
      if (recvMs === null || bytes === null) continue;
      if (aiOffset + bytes > aiPcm.length) break;
      aiSegments.push({ recvMs, pcm: aiPcm.subarray(aiOffset, aiOffset + bytes) });
      aiOffset += bytes;
    }

    const live: LiveEntry[] = [];
    for (const line of (await this.readText('live.jsonl')).split('\n')) {
      if (line === '') continue;
      try {
        live.push(JSON.parse(line) as LiveEntry);
      } catch {
        // 쓰다 만 마지막 줄은 버린다.
      }
    }
    return {
      userFrames,
      aiSegments,
      live,
      meta: await this.readMeta(),
      hasServerBuffer: serverUserFrames > 0 || aiSegments.length > 0,
      chunkFrames,
    };
  }

  async readRecordingCache(): Promise<{ path: string; info: RecordingCache } | null> {
    const text = await this.readText('recording.json');
    if (text === '') return null;
    try {
      const info = JSON.parse(text) as RecordingCache;
      await fs.access(this.file('recording.mp3'));
      return { path: this.file('recording.mp3'), info };
    } catch {
      return null;
    }
  }

  async writeRecordingCache(mp3: Buffer, info: RecordingCache): Promise<string> {
    await this.flush();
    await this.ensureDir();
    await fs.writeFile(this.file('recording.mp3'), mp3);
    await fs.writeFile(this.file('recording.json'), JSON.stringify(info));
    return this.file('recording.mp3');
  }

  async readReviewState(): Promise<ReviewRetryState> {
    const text = await this.readText('state.json');
    try {
      const value = JSON.parse(text) as Partial<ReviewRetryState>;
      return {
        attempts: typeof value.attempts === 'number' ? value.attempts : 0,
        next_retry_at_ms: typeof value.next_retry_at_ms === 'number' ? value.next_retry_at_ms : null,
      };
    } catch {
      return { attempts: 0, next_retry_at_ms: null };
    }
  }

  async writeReviewState(state: ReviewRetryState): Promise<void> {
    await this.flush();
    await this.ensureDir();
    await fs.writeFile(this.file('state.json'), JSON.stringify(state));
  }

  /** STT 결과 같은 복기 중간 산출물(재시도에서 STT를 다시 부르지 않으려고 둔다). 폴더가 지워지면 함께 사라진다. */
  async readAux<T>(name: AuxName): Promise<T | null> {
    const text = await this.readText(name);
    if (text === '') return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  async writeAux(name: AuxName, value: unknown): Promise<void> {
    await this.flush();
    await this.ensureDir();
    await fs.writeFile(this.file(name), JSON.stringify(value));
  }

  get hasPendingChunks(): boolean {
    return this.pendingChunks > 0;
  }

  async exists(): Promise<boolean> {
    try {
      await fs.access(this.dir);
      return true;
    } catch {
      return false;
    }
  }

  /** 폴더째 지운다(복기 커밋과 녹음 검증이 둘 다 끝난 뒤에만 부른다). */
  async remove(): Promise<void> {
    await this.flush();
    await fs.rm(this.dir, { recursive: true, force: true });
    this.dirReady = false;
  }
}

/** 통화별 버퍼를 연다. 같은 call_id는 같은 인스턴스(쓰기 대기열 공유). */
export class AudioBufferStore {
  private readonly open = new Map<string, CallAudioBuffer>();

  constructor(readonly baseDir: string = DEFAULT_PCM_DIR) {}

  forCall(callId: string): CallAudioBuffer {
    if (!isUlid(callId)) {
      throw new RangeError('call_id must be a ULID');
    }
    let buffer = this.open.get(callId);
    if (!buffer) {
      buffer = new CallAudioBuffer(path.join(this.baseDir, callId), callId);
      this.open.set(callId, buffer);
    }
    return buffer;
  }

  async remove(callId: string): Promise<void> {
    await this.forCall(callId).remove();
    this.open.delete(callId);
  }
}
