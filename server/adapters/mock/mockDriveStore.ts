import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  DriveStoreError,
  type DriveFileMeta,
  type DriveStore,
} from '../drive/types.js';

export type MockDriveScenario =
  | 'ok'
  | 'create_403'
  | 'create_404'
  | 'create_429'
  | 'size_mismatch'
  | 'sha256_mismatch'
  | 'sha256_null'
  | 'range_200';

export interface MockDriveCall {
  method: keyof DriveStore;
  args: unknown[];
}

export interface MockDriveStoreOptions {
  scenario?: MockDriveScenario;
  createError?: 403 | 404 | 429;
  quotaError?: 401 | 403 | 404 | 429;
  quota?: { usage: number; limit: number | null };
  readFile?: (filePath: string) => Promise<Uint8Array | Buffer>;
}

interface StoredFolder {
  id: string;
  name: string;
  parentId: string | null;
}

interface StoredFile {
  id: string;
  name: string;
  parentId: string;
  size: number;
  sha256: string;
  bytes: Buffer;
  trashed: boolean;
}

function makeHttpError(status: 401 | 403 | 404 | 429): DriveStoreError {
  if (status === 401) {
    return new DriveStoreError('auth_failed', 401, 'Mock Drive 401 auth_failed');
  }
  if (status === 403) {
    return new DriveStoreError('forbidden', 403, 'Mock Drive 403 Forbidden');
  }
  if (status === 404) {
    return new DriveStoreError('not_found', 404, 'Mock Drive 404 Not Found');
  }
  return new DriveStoreError('rate_limited_budget_exceeded', 429, 'Mock Drive 429 Rate Limited');
}

/**
 * In-memory DriveStore mock supporting failure scenario injection and call logging.
 */
export class MockDriveStore implements DriveStore {
  readonly calls: MockDriveCall[] = [];

  private readonly scenario: MockDriveScenario;
  private readonly createError?: 403 | 404 | 429;
  private quotaError?: 401 | 403 | 404 | 429;
  private readonly readFileFn: (filePath: string) => Promise<Uint8Array | Buffer>;

  private quotaState: { usage: number; limit: number | null };
  /** 앞으로 deleteForever가 실패할 횟수(S1-4 삭제 재시도 시험용). Infinity면 계속 실패한다. */
  private deleteFailuresLeft = 0;
  private deleteFailureStatus: 403 | 429 | 500 = 500;

  private seq = 0;
  private readonly folders = new Map<string, StoredFolder>();
  private readonly files = new Map<string, StoredFile>();

  constructor(options: MockDriveStoreOptions = {}) {
    this.scenario = options.scenario ?? 'ok';
    this.createError = options.createError;
    this.quotaError = options.quotaError;
    this.quotaState = options.quota ?? { usage: 1024, limit: 5_000_000_000_000 };
    this.readFileFn = options.readFile ?? ((filePath) => fs.readFile(filePath));
  }

  private getEffectiveCreateError(): 403 | 404 | 429 | undefined {
    if (this.createError) return this.createError;
    if (this.scenario === 'create_403') return 403;
    if (this.scenario === 'create_404') return 404;
    if (this.scenario === 'create_429') return 429;
    return undefined;
  }

  async ensureFolder(name: string, parentId: string | null): Promise<string> {
    this.calls.push({ method: 'ensureFolder', args: [name, parentId] });

    for (const folder of this.folders.values()) {
      if (folder.name === name && folder.parentId === parentId) {
        return folder.id;
      }
    }

    this.seq += 1;
    const id = `mock_folder_${this.seq}`;
    this.folders.set(id, { id, name, parentId });
    return id;
  }

  async uploadResumable(
    localPath: string,
    meta: { name: string; parentId: string; description: string; mime: 'audio/mpeg' },
  ): Promise<{ id: string; size: number }> {
    this.calls.push({ method: 'uploadResumable', args: [localPath, meta] });

    const injectedCreateErr = this.getEffectiveCreateError();
    if (injectedCreateErr) {
      throw makeHttpError(injectedCreateErr);
    }

    const raw = await this.readFileFn(localPath);
    const bytes = Buffer.from(raw);
    if (bytes.byteLength <= 0) {
      throw new DriveStoreError('invalid_input', null, 'Cannot upload empty (0-byte) file');
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    this.seq += 1;
    const id = `mock_file_${this.seq}`;
    this.files.set(id, {
      id,
      name: meta.name,
      parentId: meta.parentId,
      size: bytes.byteLength,
      sha256,
      bytes,
      trashed: false,
    });
    return { id, size: bytes.byteLength };
  }

  async getMeta(fileId: string): Promise<DriveFileMeta> {
    this.calls.push({ method: 'getMeta', args: [fileId] });

    const file = this.files.get(fileId);
    if (!file) {
      throw makeHttpError(404);
    }

    if (this.scenario === 'size_mismatch') {
      return {
        id: file.id,
        size: file.size + 1,
        trashed: file.trashed,
        sha256: file.sha256,
      };
    }

    if (this.scenario === 'sha256_null') {
      return {
        id: file.id,
        size: file.size,
        trashed: file.trashed,
        sha256: null,
      };
    }

    if (this.scenario === 'sha256_mismatch') {
      const altHash = file.sha256 === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
      return {
        id: file.id,
        size: file.size,
        trashed: file.trashed,
        sha256: altHash,
      };
    }

    return {
      id: file.id,
      size: file.size,
      trashed: file.trashed,
      sha256: file.sha256,
    };
  }

  async readRange(
    fileId: string,
    range: { start: number; end: number },
  ): Promise<{ status: number; body: NodeJS.ReadableStream; headers: Record<string, string> }> {
    this.calls.push({ method: 'readRange', args: [fileId, range] });

    const file = this.files.get(fileId);
    if (!file) {
      throw makeHttpError(404);
    }

    if (this.scenario === 'range_200') {
      return {
        status: 200,
        body: Readable.from([file.bytes]),
        headers: {
          'content-type': 'audio/mpeg',
          'content-length': String(file.bytes.byteLength),
        },
      };
    }

    const slice = file.bytes.subarray(range.start, range.end + 1);
    const actualEnd = Math.min(range.end, file.bytes.byteLength - 1);
    return {
      status: 206,
      body: Readable.from([slice]),
      headers: {
        'content-type': 'audio/mpeg',
        'content-range': `bytes ${range.start}-${actualEnd}/${file.bytes.byteLength}`,
        'content-length': String(slice.byteLength),
      },
    };
  }

  async deleteForever(fileId: string): Promise<void> {
    this.calls.push({ method: 'deleteForever', args: [fileId] });

    if (this.deleteFailuresLeft > 0) {
      this.deleteFailuresLeft -= 1;
      if (this.deleteFailureStatus === 500) {
        throw new DriveStoreError('api_error', 500, 'Mock Drive 500 delete failure');
      }
      throw makeHttpError(this.deleteFailureStatus);
    }
    if (!this.files.has(fileId)) {
      throw makeHttpError(404);
    }
    this.files.delete(fileId);
  }

  async listChildren(folderId: string): Promise<Array<{ id: string; name: string; size: number; trashed: boolean }>> {
    this.calls.push({ method: 'listChildren', args: [folderId] });

    const results: Array<{ id: string; name: string; size: number; trashed: boolean }> = [];
    for (const folder of this.folders.values()) {
      if (folder.parentId === folderId) {
        results.push({ id: folder.id, name: folder.name, size: 0, trashed: false });
      }
    }
    for (const file of this.files.values()) {
      if (file.parentId === folderId) {
        results.push({ id: file.id, name: file.name, size: file.size, trashed: file.trashed });
      }
    }
    return results;
  }

  async getQuota(): Promise<{ usage: number; limit: number | null }> {
    this.calls.push({ method: 'getQuota', args: [] });

    if (this.quotaError) {
      throw makeHttpError(this.quotaError);
    }
    return { ...this.quotaState };
  }

  /** 다음 `times`번의 deleteForever를 실패시킨다(기본 500 api_error). */
  failNextDeletes(times: number, status: 403 | 429 | 500 = 500): void {
    this.deleteFailuresLeft = times;
    this.deleteFailureStatus = status;
  }

  /** 이후 getQuota가 성공하게 한다(quotaError 해제). */
  quotaStatusOk(): void {
    this.quotaError = undefined;
  }

  setQuota(quota: { usage: number; limit: number | null }): void {
    this.quotaState = { ...quota };
  }

  /** 파일을 휴지통에 넣는다(영구 삭제 전 상태 시험용). 없으면 false. */
  trashFile(fileId: string): boolean {
    const file = this.files.get(fileId);
    if (!file) {
      return false;
    }
    file.trashed = true;
    return true;
  }

  hasFile(fileId: string): boolean {
    return this.files.has(fileId);
  }

  getStoredFileCount(): number {
    return this.files.size;
  }

  getStoredFolders(): StoredFolder[] {
    return Array.from(this.folders.values());
  }
}
