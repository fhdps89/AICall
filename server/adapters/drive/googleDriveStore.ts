import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { REQUEST_WAIT_DEADLINE_MS } from '../../lib/requestTimeout.js';
import type { Clock } from '../clock.js';
import {
  DriveStoreError,
  type DriveErrorCode,
  type DriveFileMeta,
  type DriveStore,
} from './types.js';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_RESUMABLE_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size';
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=storageQuota';
export const DEFAULT_BUDGET_MS = REQUEST_WAIT_DEADLINE_MS;
const DEFAULT_INITIAL_BACKOFF_MS = 200;
const TOKEN_EXPIRY_BUFFER_MS = 60_000;
const VERIFY_RANGE_END_BYTE = 16_383; // First 16KB (0..16383)

// 드라이브가 sha256Checksum을 주는지 실측 11번 [미확인], §3.6 #21 찬식님 확인 대기, EL 선택=설계서 v1.8 쪽(SHA-256 필수, 대체 검증 없음).
export const DRIVE_VERIFY_SHA256_MODE = 'required' as const; // TODO(S0-2): confirm

export type FetchFn = typeof globalThis.fetch;

export interface GoogleDriveStoreOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch: FetchFn;
  clock: Clock;
  readFile?: (filePath: string) => Promise<Uint8Array | Buffer>;
  stat?: (filePath: string) => Promise<{ size: number }>;
  sleep?: (ms: number) => Promise<void>;
  budgetMs?: number;
  initialBackoffMs?: number;
}

export type VerifyFailReason =
  | 'trashed'
  | 'size_mismatch'
  | 'sha256_unavailable'
  | 'sha256_mismatch'
  | 'range_not_206'
  | 'verify_error';

export type VerifyUploadedResult =
  | { ok: true }
  | { ok: false; reason: VerifyFailReason; deleted: boolean };

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

const RATE_LIMIT_403_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

function classifyHttpStatus(status: number): DriveErrorCode {
  if (status === 401) return 'auth_failed';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited_budget_exceeded';
  return 'api_error';
}

function isRateLimit403Body(body: Record<string, unknown> | null): boolean {
  if (!body) return false;
  const errorObj = body.error;
  if (!errorObj || typeof errorObj !== 'object') return false;
  const errors = (errorObj as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return false;
  return errors.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const reason = (entry as { reason?: unknown }).reason;
    return typeof reason === 'string' && RATE_LIMIT_403_REASONS.has(reason);
  });
}

function toNodeReadable(body: Response['body']): NodeJS.ReadableStream {
  if (!body) {
    return Readable.from([]);
  }
  const maybeNode = body as unknown as { pipe?: unknown; getReader?: unknown };
  if (typeof maybeNode.pipe === 'function') {
    return body as unknown as NodeJS.ReadableStream;
  }
  if (typeof maybeNode.getReader === 'function') {
    return Readable.fromWeb(body as unknown as NodeWebReadableStream);
  }
  return Readable.from([]);
}

function drainStreamQuietly(stream: NodeJS.ReadableStream): void {
  const destroyable = stream as { destroy?: () => void; resume?: () => void };
  if (typeof destroyable.destroy === 'function') {
    destroyable.destroy();
  } else if (typeof destroyable.resume === 'function') {
    destroyable.resume();
  }
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function computeRetryDelayMs(res: Response, attempt: number, initialBackoffMs: number): number {
  const retryAfterHeader = res.headers.get('retry-after');
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
  }
  return initialBackoffMs * 2 ** attempt;
}

/**
 * Drive v3 REST adapter using injected fetch and OAuth2 refresh token exchange.
 * Uses resumable upload exclusively and omits all public sharing endpoints.
 */
export class GoogleDriveStore implements DriveStore {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly refreshToken: string;
  private readonly fetchFn: FetchFn;
  private readonly clock: Clock;
  private readonly readFileFn: (filePath: string) => Promise<Uint8Array | Buffer>;
  private readonly statFn: (filePath: string) => Promise<{ size: number }>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly budgetMs: number;
  private readonly initialBackoffMs: number;

  private cachedAccessToken: string | null = null;
  private accessTokenExpiresAtMs = 0;

  constructor(options: GoogleDriveStoreOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.refreshToken = options.refreshToken;
    this.fetchFn = options.fetch;
    this.clock = options.clock;
    this.readFileFn = options.readFile ?? ((filePath) => fs.readFile(filePath));
    this.statFn = options.stat ?? ((filePath) => fs.stat(filePath));
    this.sleepFn = options.sleep ?? (async () => {});
    this.budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    const nowMs = this.clock.now().getTime();
    if (!forceRefresh && this.cachedAccessToken && nowMs < this.accessTokenExpiresAtMs) {
      return this.cachedAccessToken;
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await this.fetchFn(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const data = await parseJsonSafe(res);
    const errorField = typeof data?.error === 'string' ? data.error : '';
    if (!res.ok || errorField.length > 0) {
      this.cachedAccessToken = null;
      this.accessTokenExpiresAtMs = 0;
      const isAuthFailure =
        res.status === 401 ||
        res.status === 400 ||
        errorField === 'invalid_grant' ||
        errorField === 'invalid_client' ||
        errorField === 'unauthorized_client';
      if (isAuthFailure) {
        throw new DriveStoreError(
          'auth_failed',
          res.status,
          `Drive OAuth authentication failed (${errorField || `HTTP_${res.status}`})`,
        );
      }
      throw new DriveStoreError(
        classifyHttpStatus(res.status),
        res.status,
        `Drive OAuth token endpoint failed with HTTP ${res.status}`,
      );
    }

    const accessToken = typeof data?.access_token === 'string' ? data.access_token : '';
    if (accessToken.length === 0) {
      throw new DriveStoreError('auth_failed', res.status, 'Drive OAuth response missing access_token');
    }

    const expiresInSec = typeof data?.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
    this.cachedAccessToken = accessToken;
    this.accessTokenExpiresAtMs = nowMs + Math.max(0, expiresInSec * 1000 - TOKEN_EXPIRY_BUFFER_MS);
    return accessToken;
  }

  private async requestWithRetry(
    buildRequest: (accessToken: string | null) => { url: string; init: RequestInit },
    requiresAuth = true,
  ): Promise<Response> {
    const startMs = this.clock.now().getTime();
    let simulatedSleepMs = 0;
    let attempt = 0;
    let retriedAuth = false;

    while (true) {
      const token = requiresAuth ? await this.getAccessToken(false) : null;
      const { url, init } = buildRequest(token);
      const res = await this.fetchFn(url, init);

      if (res.status === 401) {
        if (requiresAuth && !retriedAuth) {
          retriedAuth = true;
          this.cachedAccessToken = null;
          this.accessTokenExpiresAtMs = 0;
          await this.getAccessToken(true);
          continue;
        }
        throw new DriveStoreError('auth_failed', 401, 'Drive API returned 401 auth_failed');
      }

      let isRateLimited = res.status === 429;
      if (res.status === 403) {
        const errBody = await parseJsonSafe(res);
        if (isRateLimit403Body(errBody)) {
          isRateLimited = true;
        } else {
          throw new DriveStoreError('forbidden', 403, 'Drive API request failed with status 403');
        }
      }

      if (isRateLimited) {
        const delayMs = computeRetryDelayMs(res, attempt, this.initialBackoffMs);
        const clockElapsed = Math.max(0, this.clock.now().getTime() - startMs);
        const usedBudget = Math.max(clockElapsed, simulatedSleepMs);
        if (usedBudget + delayMs > this.budgetMs) {
          throw new DriveStoreError(
            'rate_limited_budget_exceeded',
            res.status,
            `Drive API rate limited (${res.status}): retry budget exceeded`,
          );
        }
        simulatedSleepMs += delayMs;
        attempt += 1;
        await this.sleepFn(delayMs);
        continue;
      }

      if (!res.ok) {
        const code = classifyHttpStatus(res.status);
        throw new DriveStoreError(code, res.status, `Drive API request failed with status ${res.status}`);
      }

      return res;
    }
  }

  async ensureFolder(name: string, parentId: string | null): Promise<string> {
    const escapedName = escapeDriveQueryLiteral(name);
    const parentClause = parentId
      ? `'${escapeDriveQueryLiteral(parentId)}' in parents`
      : "'root' in parents";
    const query = `mimeType = 'application/vnd.google-apps.folder' and name = '${escapedName}' and trashed = false and ${parentClause}`;
    const searchUrl = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=files(id,name)&pageSize=10`;

    const searchRes = await this.requestWithRetry((token) => ({
      url: searchUrl,
      init: {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    }));

    const searchJson = await parseJsonSafe(searchRes);
    const files = Array.isArray(searchJson?.files) ? searchJson.files : [];
    const first = files[0] as { id?: unknown } | undefined;
    if (first && typeof first.id === 'string' && first.id.length > 0) {
      return first.id;
    }

    const metadata: Record<string, unknown> = {
      name,
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId !== null) {
      metadata.parents = [parentId];
    }

    const createRes = await this.requestWithRetry((token) => ({
      url: `${DRIVE_FILES_URL}?fields=id`,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: JSON.stringify(metadata),
      },
    }));

    const createJson = await parseJsonSafe(createRes);
    const createdId = typeof createJson?.id === 'string' ? createJson.id : '';
    if (!createdId) {
      throw new DriveStoreError('api_error', createRes.status, 'Drive folder creation returned empty id');
    }
    return createdId;
  }

  async uploadResumable(
    localPath: string,
    meta: { name: string; parentId: string; description: string; mime: 'audio/mpeg' },
  ): Promise<{ id: string; size: number }> {
    const fileStat = await this.statFn(localPath);
    if (fileStat.size <= 0) {
      throw new DriveStoreError('invalid_input', null, 'Cannot upload empty (0-byte) file');
    }

    const bytes = await this.readFileFn(localPath);
    const totalBytes = bytes.byteLength;
    if (totalBytes <= 0) {
      throw new DriveStoreError('invalid_input', null, 'Cannot upload empty (0-byte) file');
    }

    const initRes = await this.requestWithRetry((token) => ({
      url: DRIVE_UPLOAD_RESUMABLE_URL,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': meta.mime,
          'X-Upload-Content-Length': String(totalBytes),
        },
        body: JSON.stringify({
          name: meta.name,
          parents: [meta.parentId],
          description: meta.description,
          mimeType: meta.mime,
        }),
      },
    }));

    const sessionUri = initRes.headers.get('location');
    if (!sessionUri) {
      throw new DriveStoreError('api_error', initRes.status, 'Drive resumable session missing Location header');
    }

    const payloadBytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const putRes = await this.requestWithRetry(
      () => ({
        url: sessionUri,
        init: {
          method: 'PUT',
          headers: {
            'Content-Type': meta.mime,
            'Content-Length': String(totalBytes),
            'Content-Range': `bytes 0-${totalBytes - 1}/${totalBytes}`,
          },
          body: payloadBytes,
        },
      }),
      false,
    );

    const putJson = await parseJsonSafe(putRes);
    const id = typeof putJson?.id === 'string' ? putJson.id : '';
    if (!id) {
      throw new DriveStoreError('api_error', putRes.status, 'Drive upload completion missing file id');
    }
    const size =
      putJson?.size !== undefined && putJson?.size !== null && Number.isFinite(Number(putJson.size))
        ? Number(putJson.size)
        : totalBytes;
    return { id, size };
  }

  async getMeta(fileId: string): Promise<DriveFileMeta> {
    const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=id,size,trashed,sha256Checksum`;
    const res = await this.requestWithRetry((token) => ({
      url,
      init: {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    }));

    const json = await parseJsonSafe(res);
    const id = typeof json?.id === 'string' ? json.id : fileId;
    const size = Number(json?.size ?? 0);
    const trashed = Boolean(json?.trashed);
    const sha256 =
      typeof json?.sha256Checksum === 'string' && json.sha256Checksum.length > 0
        ? json.sha256Checksum
        : null;
    return { id, size, trashed, sha256 };
  }

  async readRange(
    fileId: string,
    range: { start: number; end: number },
  ): Promise<{ status: number; body: NodeJS.ReadableStream; headers: Record<string, string> }> {
    const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`;
    const res = await this.requestWithRetry((token) => ({
      url,
      init: {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Range: `bytes=${range.start}-${range.end}`,
        },
      },
    }));

    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    return {
      status: res.status,
      body: toNodeReadable(res.body),
      headers,
    };
  }

  async deleteForever(fileId: string): Promise<void> {
    const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`;
    await this.requestWithRetry((token) => ({
      url,
      init: {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    }));
  }

  async listChildren(folderId: string): Promise<Array<{ id: string; name: string; size: number; trashed: boolean }>> {
    const escapedId = escapeDriveQueryLiteral(folderId);
    // 휴지통 파일도 돌려준다. 만료된 녹음이 휴지통에 있으면 영구 삭제하고 메타를 비운다.
    const query = `'${escapedId}' in parents`;
    const results: Array<{ id: string; name: string; size: number; trashed: boolean }> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const url = `${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=nextPageToken,files(id,name,size,trashed)&pageSize=1000${tokenParam}`;
      const res = await this.requestWithRetry((token) => ({
        url,
        init: {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      }));

      const json = await parseJsonSafe(res);
      const files = Array.isArray(json?.files) ? json.files : [];
      for (const item of files) {
        const rec = (item ?? {}) as { id?: unknown; name?: unknown; size?: unknown; trashed?: unknown };
        results.push({
          id: typeof rec.id === 'string' ? rec.id : '',
          name: typeof rec.name === 'string' ? rec.name : '',
          size: Number(rec.size ?? 0),
          trashed: rec.trashed === true,
        });
      }
      const next = json?.nextPageToken;
      if (typeof next !== 'string' || next.length === 0) {
        return results;
      }
      pageToken = next;
    }
    throw new DriveStoreError('api_error', 200, 'Drive listChildren exceeded page limit');
  }

  async getQuota(): Promise<{ usage: number; limit: number | null }> {
    const res = await this.requestWithRetry((token) => ({
      url: DRIVE_ABOUT_URL,
      init: {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    }));

    const json = await parseJsonSafe(res);
    const sq =
      json?.storageQuota && typeof json.storageQuota === 'object'
        ? (json.storageQuota as { usage?: unknown; limit?: unknown })
        : {};
    const usage = Number(sq.usage ?? 0);
    const limit =
      sq.limit !== undefined && sq.limit !== null && Number.isFinite(Number(sq.limit))
        ? Number(sq.limit)
        : null;
    return { usage, limit };
  }
}

async function deleteOnVerificationFailure(store: DriveStore, fileId: string): Promise<boolean> {
  try {
    await store.deleteForever(fileId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies an uploaded file in Drive in strict order:
 * 1) getMeta size match (and not trashed)
 * 2) SHA-256 match (DRIVE_VERIFY_SHA256_MODE='required' -> fail on null)
 * 3) readRange(0..16383) returns HTTP 206
 * Deletes the uploaded file immediately on any mismatch.
 */
export async function verifyUploaded(
  store: DriveStore,
  fileId: string,
  expected: { size: number; sha256: string },
): Promise<VerifyUploadedResult> {
  let meta: DriveFileMeta;
  try {
    meta = await store.getMeta(fileId);
  } catch {
    const deleted = await deleteOnVerificationFailure(store, fileId);
    return { ok: false, reason: 'verify_error', deleted };
  }

  if (meta.trashed) {
    const deleted = await deleteOnVerificationFailure(store, fileId);
    return { ok: false, reason: 'trashed', deleted };
  }

  if (meta.size !== expected.size) {
    const deleted = await deleteOnVerificationFailure(store, fileId);
    return { ok: false, reason: 'size_mismatch', deleted };
  }

  // §3.6 #21 찬식님 확인 대기 항목에 대한 EL 선택: 설계서 v1.8 기준(SHA-256 필수, 대체 검증 없음).
  if (DRIVE_VERIFY_SHA256_MODE === 'required') {
    if (meta.sha256 === null) {
      const deleted = await deleteOnVerificationFailure(store, fileId);
      return { ok: false, reason: 'sha256_unavailable', deleted };
    }
    if (meta.sha256.toLowerCase() !== expected.sha256.toLowerCase()) {
      const deleted = await deleteOnVerificationFailure(store, fileId);
      return { ok: false, reason: 'sha256_mismatch', deleted };
    }
  }

  try {
    const rangeRes = await store.readRange(fileId, { start: 0, end: VERIFY_RANGE_END_BYTE });
    drainStreamQuietly(rangeRes.body);
    if (rangeRes.status !== 206) {
      const deleted = await deleteOnVerificationFailure(store, fileId);
      return { ok: false, reason: 'range_not_206', deleted };
    }
  } catch {
    const deleted = await deleteOnVerificationFailure(store, fileId);
    return { ok: false, reason: 'verify_error', deleted };
  }

  return { ok: true };
}
