/**
 * Ts in E-18 (Date or ISO-8601 string in spike/storage serialization).
 */
export type DriveTimestamp = Date | string;

export interface DriveFileMeta {
  id: string;
  size: number;
  trashed: boolean;
  sha256: string | null;
}

export interface DriveStore {
  ensureFolder(name: string, parentId: string | null): Promise<string>;
  uploadResumable(
    localPath: string,
    meta: { name: string; parentId: string; description: string; mime: 'audio/mpeg' },
  ): Promise<{ id: string; size: number }>;
  getMeta(fileId: string): Promise<DriveFileMeta>;
  readRange(
    fileId: string,
    range: { start: number; end: number },
  ): Promise<{ status: number; body: NodeJS.ReadableStream; headers: Record<string, string> }>;
  deleteForever(fileId: string): Promise<void>;
  listChildren(folderId: string): Promise<Array<{ id: string; name: string; size: number; trashed: boolean }>>;
  getQuota(): Promise<{ usage: number; limit: number | null }>;
}

// E-18 system_state/drive
export interface DriveState {
  root_id: string;
  lectures_id: string;
  recordings_id: string;
  user_folders: Record<string, { lectures_id: string; recordings_id: string }>;
  /** Ts (E-18): Date or ISO string */
  updated_at: DriveTimestamp;
}

export type DriveErrorCode =
  | 'auth_failed'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited_budget_exceeded'
  | 'invalid_input'
  | 'api_error';

export class DriveStoreError extends Error {
  readonly code: DriveErrorCode;
  readonly status: number | null;

  constructor(code: DriveErrorCode, status: number | null, message: string) {
    super(message);
    this.name = 'DriveStoreError';
    this.code = code;
    this.status = status;
  }
}

export function isDriveErrorStatus(err: unknown, targetStatus: 403 | 404 | 429 | 401): boolean {
  if (err instanceof DriveStoreError) {
    if (err.code === 'rate_limited_budget_exceeded') {
      return targetStatus === 429;
    }
    if (err.status === targetStatus) {
      return true;
    }
    if (targetStatus === 403 && err.code === 'forbidden') return true;
    if (targetStatus === 404 && err.code === 'not_found') return true;
    if (targetStatus === 401 && err.code === 'auth_failed') return true;
    return false;
  }
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown };
    if (rec.code === 'rate_limited_budget_exceeded') {
      return targetStatus === 429;
    }
    if (rec.status === targetStatus) return true;
    if (targetStatus === 403 && rec.code === 'forbidden') return true;
    if (targetStatus === 404 && rec.code === 'not_found') return true;
  }
  return false;
}
