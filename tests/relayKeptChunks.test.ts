import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isServerRelayUrl, RELAY_KEPT_CHUNK_TTL_MS } from '../src/services/firebase/uploadPolicy.ts';
import {
  deleteRelayKeptChunks,
  getAllPendingChunks,
  type LocalRecordingChunk,
} from '../src/services/recording/chunkIndexedDb.ts';

function chunk(id: string, sessionId: string, extra: Partial<LocalRecordingChunk> = {}): LocalRecordingChunk {
  return {
    id,
    sessionId,
    userId: 'u1',
    index: 0,
    blob: new Blob(['audio']),
    mimeType: 'audio/webm',
    durationSeconds: 10,
    timestamp: 10_000,
    createdAt: '2026-11-29T00:00:00.000Z',
    uploaded: false,
    ...extra,
  };
}

// Only the store calls the module under test makes: getAll and delete.
function fakeIndexedDb(initial: LocalRecordingChunk[]) {
  const storeMap = new Map(initial.map((c) => [c.id, c]));
  const fakeIndexedDB = {
    open: () => {
      const openReq: Record<string, any> = {};
      queueMicrotask(() => {
        openReq.result = {
          objectStoreNames: { contains: () => true },
          transaction: () => {
            const tx: Record<string, any> = {};
            let ops = 0;
            const finish = () => {
              ops--;
              if (ops === 0) queueMicrotask(() => tx.oncomplete?.());
            };
            tx.objectStore = () => ({
              getAll: () => {
                const req: Record<string, any> = {};
                ops++;
                queueMicrotask(() => {
                  req.result = Array.from(storeMap.values());
                  req.onsuccess?.();
                  finish();
                });
                return req;
              },
              delete: (id: string) => {
                const req: Record<string, any> = {};
                ops++;
                queueMicrotask(() => {
                  storeMap.delete(id);
                  req.onsuccess?.();
                  finish();
                });
                return req;
              },
            });
            return tx;
          },
        };
        openReq.onsuccess?.();
      });
      return openReq;
    },
  };
  return { fakeIndexedDB, storeMap };
}

test('isServerRelayUrl recognises the relay file URL only', () => {
  assert.equal(isServerRelayUrl('/api/recordings/file?path=recordings%2Fs%2Fchunk_0000_1.webm'), true);
  assert.equal(isServerRelayUrl('https://firebasestorage.googleapis.com/v0/b/x/o/y?token=t'), false);
  assert.equal(isServerRelayUrl('/api/recordings/storage-file?path=x'), false);
  assert.equal(isServerRelayUrl(undefined), false);
  assert.equal(isServerRelayUrl(null), false);
  assert.equal(RELAY_KEPT_CHUNK_TTL_MS, 7 * 24 * 60 * 60 * 1000);
});

test('relay-kept chunks are not pending uploads, and are removed only once their session review is saved', async () => {
  const prevWindow = (globalThis as any).window;
  const { fakeIndexedDB, storeMap } = fakeIndexedDb([
    chunk('a_0', 'a', { uploaded: true, relayUploaded: true }),
    chunk('a_1', 'a', { uploaded: false }), // still waiting for a real upload: not touched
    chunk('b_0', 'b', { uploaded: true, relayUploaded: true }), // another session
  ]);
  (globalThis as any).window = { indexedDB: fakeIndexedDB };
  try {
    assert.deepEqual((await getAllPendingChunks()).map((c) => c.id), ['a_1']);
    assert.equal(await deleteRelayKeptChunks('a'), 1);
    assert.deepEqual(Array.from(storeMap.keys()).sort(), ['a_1', 'b_0']);
    assert.equal(await deleteRelayKeptChunks('a'), 0);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
});

test('PR-07 gate r1: the transcript draft is awaited, and an older mic init cannot clear a newer one\'s in-flight flag', () => {
  const pipe = fs.readFileSync(path.join(process.cwd(), 'src/services/review/reviewPipeline.ts'), 'utf8');
  assert.match(pipe, /await saveSessionSttFinalDraft\(/);
  assert.doesNotMatch(pipe, /void saveSessionSttFinalDraft\(/);
  const live = fs.readFileSync(path.join(process.cwd(), 'src/services/providers/geminiLiveProvider.ts'), 'utf8');
  assert.match(live, /const micInitToken = \+\+this\.micInitToken;/);
  assert.match(live, /if \(this\.micInitToken === micInitToken\) this\.micInitInFlight = false;/);
});
