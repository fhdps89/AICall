import { describe, expect, test } from 'vitest';
import {
  MAX_BATCH_BYTES,
  finalizeCall,
  planBatches,
  shouldClearBackup,
  type BackupBatch,
  type BackupFrame,
  type BackupTransport,
  type FrameStore,
} from '../../../client/src/call/chunkBackup.js';

const frame = (seq: number, bytes = 4, fill = seq): BackupFrame => ({ seq, pcm: new Uint8Array(bytes).fill(fill) });

describe('planBatches', () => {
  test('groups consecutive seqs in order and records the first seq and frame size', () => {
    const batches = planBatches([frame(2), frame(0), frame(1)]);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ seq: 0, frameBytes: 4 });
    expect(Array.from(batches[0]!.body)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2]);
  });

  test('a seq gap or a frame-size change starts a new batch', () => {
    const batches = planBatches([frame(0), frame(1), frame(3), frame(4, 8)]);
    expect(batches.map((b) => [b.seq, b.body.length])).toEqual([[0, 8], [3, 4], [4, 8]]);
  });

  test('no batch exceeds the limit (1MB by default)', () => {
    const frames = Array.from({ length: 700 }, (_, i) => frame(i, 3200));
    const batches = planBatches(frames);
    expect(batches.every((b) => b.body.length <= MAX_BATCH_BYTES)).toBe(true);
    expect(batches.reduce((sum, b) => sum + b.body.length, 0)).toBe(700 * 3200);
    expect(batches).toHaveLength(3);
  });

  test('zero frames means zero batches', () => {
    expect(planBatches([])).toEqual([]);
  });
});

describe('shouldClearBackup', () => {
  const detail = (status: string, upload: string | null) =>
    ({ session: { status }, recording: upload === null ? null : { upload_status: upload } }) as never;
  test('only when reviewed AND the recording is verified', () => {
    expect(shouldClearBackup(detail('reviewed', 'verified'))).toBe(true);
    expect(shouldClearBackup(detail('reviewed', 'upload_pending'))).toBe(false);
    expect(shouldClearBackup(detail('reviewed', null))).toBe(false);
    expect(shouldClearBackup(detail('ended', 'verified'))).toBe(false);
    expect(shouldClearBackup(null)).toBe(false);
  });
});

describe('finalizeCall', () => {
  const makeStore = (frames: BackupFrame[]): FrameStore & { cleared: string[] } => ({
    cleared: [],
    put: async () => undefined,
    list: async () => frames,
    clear(callId: string) {
      this.cleared.push(callId);
      return Promise.resolve();
    },
  });
  const transport = (overrides: Partial<BackupTransport> = {}, posted: BackupBatch[] = []): BackupTransport => ({
    postChunk: async (_id, batch) => void posted.push(batch),
    endCall: async () => ({ review: 'reviewed' }),
    getDetail: async () => ({ session: { status: 'reviewed' }, transcript: null, recording: { upload_status: 'verified' } }) as never,
    ...overrides,
  });

  test('uploads, ends, verifies on the server, then clears', async () => {
    const store = makeStore([frame(0), frame(1)]);
    const posted: BackupBatch[] = [];
    const result = await finalizeCall('c1', store, transport({}, posted));
    expect(result).toEqual({ uploaded: 1, failed: 0, review: 'reviewed', cleared: true });
    expect(store.cleared).toEqual(['c1']);
  });

  test('keeps the backup while the recording is not verified yet', async () => {
    const store = makeStore([frame(0)]);
    const result = await finalizeCall('c1', store, transport({ getDetail: async () => ({ session: { status: 'reviewed' }, transcript: null, recording: { upload_status: 'upload_pending' } }) as never }));
    expect(result.cleared).toBe(false);
    expect(store.cleared).toEqual([]);
  });

  test('keeps the backup when a chunk upload failed, and still asks the server to end the call', async () => {
    const store = makeStore([frame(0)]);
    const result = await finalizeCall('c1', store, transport({ postChunk: async () => Promise.reject(new Error('net')) }));
    expect(result).toMatchObject({ uploaded: 0, failed: 1, review: 'reviewed', cleared: false });
    expect(store.cleared).toEqual([]);
  });

  test('keeps the backup when the end request itself fails', async () => {
    const store = makeStore([frame(0)]);
    const result = await finalizeCall('c1', store, transport({ endCall: async () => Promise.reject(new Error('net')) }));
    expect(result.review).toBe('unknown');
    expect(store.cleared).toEqual([]);
  });
});
