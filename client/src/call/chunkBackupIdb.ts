import type { FrameStore } from './chunkBackup';

// 브라우저 전용(IndexedDB). 순수 로직은 chunkBackup.ts에 두어 노드 시험이 DOM 없이 돌게 한다.
const DB_NAME = 'onecall-call-backup';
const STORE_NAME = 'frames';

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(STORE_NAME, { keyPath: ['call_id', 'seq'] });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

/** 실제 IndexedDB 저장소. 열지 못하면(비공개 모드 등) 조용히 백업 없이 진행한다. */
export function createIndexedDbFrameStore(): FrameStore {
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const db = (): Promise<IDBDatabase | null> => {
    dbPromise ??= openDb().catch(() => null);
    return dbPromise;
  };
  const range = (callId: string): IDBKeyRange => IDBKeyRange.bound([callId, 0], [callId, 0xffff_ffff]);
  return {
    async put(callId, seq, pcm) {
      const handle = await db();
      if (handle === null) return;
      await requestToPromise(handle.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put({ call_id: callId, seq, pcm }));
    },
    async list(callId) {
      const handle = await db();
      if (handle === null) return [];
      const rows = (await requestToPromise(handle.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll(range(callId)))) as Array<{ seq: number; pcm: Uint8Array }>;
      return rows.map((row) => ({ seq: row.seq, pcm: row.pcm }));
    },
    async clear(callId) {
      const handle = await db();
      if (handle === null) return;
      await requestToPromise(handle.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).delete(range(callId)));
    },
  };
}
