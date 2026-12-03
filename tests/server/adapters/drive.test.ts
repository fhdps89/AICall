import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import {
  DEFAULT_BUDGET_MS,
  DRIVE_VERIFY_SHA256_MODE,
  GoogleDriveStore,
  verifyUploaded,
  type FetchFn,
} from '../../../server/adapters/drive/googleDriveStore.js';
import {
  DriveStoreError,
  isDriveErrorStatus,
} from '../../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { REQUEST_WAIT_DEADLINE_MS } from '../../../server/lib/requestTimeout.js';

const FAKE_CLIENT_ID = 'FAKE_DRIVE_CLIENT_ID_S0_2';
const FAKE_CLIENT_SECRET = 'FAKE_DRIVE_CLIENT_SECRET_S0_2';
const FAKE_REFRESH_TOKEN = 'FAKE_DRIVE_REFRESH_TOKEN_S0_2';
const FAKE_ACCESS_TOKEN = 'FAKE_DRIVE_ACCESS_TOKEN_S0_2';
const FAKE_SECRETS = [FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_REFRESH_TOKEN, FAKE_ACCESS_TOKEN];

interface RecordedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function normalizeHeaders(headers?: ConstructorParameters<typeof Headers>[0]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function createJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

async function listSourceFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSourceFilesRecursive(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('server/adapters/drive GoogleDriveStore & verifyUploaded', () => {
  it('uses uploadType=resumable exclusively even for small files and never calls uploadType=media or multipart', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const fetchCalls: RecordedFetchCall[] = [];
    const smallPayload = Buffer.from('FAKE_SMALL_AUDIO_16B');

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      fetchCalls.push({
        url,
        method,
        headers: normalizeHeaders(init?.headers),
        body: init?.body,
      });

      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, {
          access_token: FAKE_ACCESS_TOKEN,
          expires_in: 3600,
        });
      }
      if (
        method === 'POST' &&
        url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable')
      ) {
        return new Response(null, {
          status: 200,
          headers: {
            location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=FAKE_SESSION_1',
          },
        });
      }
      if (url.includes('upload_id=FAKE_SESSION_1') && method === 'PUT') {
        return createJsonResponse(200, {
          id: 'drive_file_small_1',
          size: String(smallPayload.byteLength),
        });
      }
      throw new Error(`Unexpected fetch URL: ${method} ${url}`);
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      stat: async () => ({ size: smallPayload.byteLength }),
      readFile: async () => smallPayload,
    });

    const uploaded = await store.uploadResumable('/tmp/small.mp3', {
      name: 'small.mp3',
      parentId: 'folder_lectures_1',
      description: 'small test upload',
      mime: 'audio/mpeg',
    });

    expect(uploaded).toEqual({ id: 'drive_file_small_1', size: smallPayload.byteLength });
    const uploadUrls = fetchCalls.map((c) => c.url).filter((u) => u.includes('/upload/drive/v3/files'));
    expect(uploadUrls.length).toBe(2);
    for (const url of uploadUrls) {
      expect(url).toContain('uploadType=resumable');
      expect(url).not.toContain('uploadType=media');
      expect(url).not.toContain('uploadType=multipart');
    }
  });

  it('rejects 0-byte files before making any fetch request', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const fetchCalls: string[] = [];
    const mockFetch: FetchFn = async (input) => {
      fetchCalls.push(typeof input === 'string' ? input : input.toString());
      throw new Error('fetch should not be called for 0-byte file');
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      stat: async () => ({ size: 0 }),
      readFile: async () => Buffer.alloc(0),
    });

    await expect(
      store.uploadResumable('/tmp/empty.mp3', {
        name: 'empty.mp3',
        parentId: 'folder_1',
        description: 'empty',
        mime: 'audio/mpeg',
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    expect(fetchCalls).toHaveLength(0);
  });

  it('classifies invalid_grant as auth_failed without leaking tokens or secrets', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(400, {
          error: 'invalid_grant',
          error_description: 'Token has been expired or revoked.',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
    });

    let caught: unknown;
    try {
      await store.getQuota();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DriveStoreError);
    const err = caught as DriveStoreError;
    expect(err.code).toBe('auth_failed');
    for (const secret of FAKE_SECRETS) {
      expect(err.message).not.toContain(secret);
      expect(String(err.stack ?? '')).not.toContain(secret);
    }
  });

  it('retries 429 with injected sleep and clock and fails with rate_limited_budget_exceeded when budget is exceeded', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const sleepDurations: number[] = [];
    let quotaCalls = 0;

    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, {
          access_token: FAKE_ACCESS_TOKEN,
          expires_in: 3600,
        });
      }
      quotaCalls += 1;
      return createJsonResponse(429, { error: { code: 429, message: 'Rate Limit Exceeded' } });
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      sleep: async (ms) => {
        sleepDurations.push(ms);
        clock.advanceBy(ms);
      },
      budgetMs: 700,
      initialBackoffMs: 200,
    });

    await expect(store.getQuota()).rejects.toMatchObject({
      code: 'rate_limited_budget_exceeded',
      status: 429,
    });

    // 200ms + 400ms = 600ms <= 700ms, next 800ms would make 1400ms > 700ms
    expect(sleepDurations).toEqual([200, 400]);
    expect(quotaCalls).toBe(3);
  });

  it('caps DEFAULT_BUDGET_MS at REQUEST_WAIT_DEADLINE_MS (<= 3000ms) and throws rate_limited_budget_exceeded when cumulative waits exceed it', async () => {
    expect(DEFAULT_BUDGET_MS).toBe(REQUEST_WAIT_DEADLINE_MS);
    expect(DEFAULT_BUDGET_MS).toBeLessThanOrEqual(3000);

    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const sleepDurations: number[] = [];

    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, {
          access_token: FAKE_ACCESS_TOKEN,
          expires_in: 3600,
        });
      }
      return createJsonResponse(429, { error: { code: 429, message: 'Rate Limit Exceeded' } });
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      sleep: async (ms) => {
        sleepDurations.push(ms);
        clock.advanceBy(ms);
      },
    });

    await expect(store.getQuota()).rejects.toMatchObject({
      code: 'rate_limited_budget_exceeded',
      status: 429,
    });

    // Default initialBackoffMs=200: 200 + 400 + 800 + 1600 = 3000 <= 3000, next 3200 would exceed 3000
    expect(sleepDurations).toEqual([200, 400, 800, 1600]);
    expect(sleepDurations.reduce((acc, v) => acc + v, 0)).toBeLessThanOrEqual(3000);
  });

  it.each(['rateLimitExceeded', 'userRateLimitExceeded'] as const)(
    'retries 403 with error.errors[].reason=%s using the same backoff as 429',
    async (reason) => {
      const clock = new FixedClock('2026-12-03T00:00:00.000Z');
      const sleepDurations: number[] = [];
      let quotaCalls = 0;

      const mockFetch: FetchFn = async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://oauth2.googleapis.com/token') {
          return createJsonResponse(200, {
            access_token: FAKE_ACCESS_TOKEN,
            expires_in: 3600,
          });
        }
        quotaCalls += 1;
        if (quotaCalls <= 2) {
          return createJsonResponse(403, {
            error: {
              code: 403,
              errors: [{ domain: 'usageLimits', reason, message: 'Rate limit exceeded' }],
            },
          });
        }
        return createJsonResponse(200, {
          storageQuota: { usage: '2048', limit: '999999' },
        });
      };

      const store = new GoogleDriveStore({
        clientId: FAKE_CLIENT_ID,
        clientSecret: FAKE_CLIENT_SECRET,
        refreshToken: FAKE_REFRESH_TOKEN,
        fetch: mockFetch,
        clock,
        sleep: async (ms) => {
          sleepDurations.push(ms);
          clock.advanceBy(ms);
        },
        budgetMs: 1000,
        initialBackoffMs: 200,
      });

      const quota = await store.getQuota();
      expect(quota).toEqual({ usage: 2048, limit: 999999 });
      expect(sleepDurations).toEqual([200, 400]);
      expect(quotaCalls).toBe(3);
    },
  );

  it('throws rate_limited_budget_exceeded (not forbidden) when 403 rate limit exhausts budget, and classifies other 403 immediately as forbidden', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const rateLimitSleeps: number[] = [];

    const rateLimitFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 });
      }
      return createJsonResponse(403, {
        error: {
          code: 403,
          errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded' }],
        },
      });
    };

    const rateLimitedStore = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: rateLimitFetch,
      clock,
      sleep: async (ms) => {
        rateLimitSleeps.push(ms);
        clock.advanceBy(ms);
      },
      budgetMs: 250,
      initialBackoffMs: 200,
    });

    let rateErr: unknown;
    try {
      await rateLimitedStore.getQuota();
    } catch (err) {
      rateErr = err;
    }
    expect(rateErr).toBeInstanceOf(DriveStoreError);
    expect((rateErr as DriveStoreError).code).toBe('rate_limited_budget_exceeded');
    expect(isDriveErrorStatus(rateErr, 403)).toBe(false);
    expect(isDriveErrorStatus(rateErr, 429)).toBe(true);
    expect(rateLimitSleeps).toEqual([200]);

    // Non-rate-limit 403 must fail immediately as forbidden with zero retries
    const forbiddenSleeps: number[] = [];
    let forbiddenCalls = 0;
    const forbiddenFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 });
      }
      forbiddenCalls += 1;
      return createJsonResponse(403, {
        error: {
          code: 403,
          errors: [{ domain: 'global', reason: 'forbiddenByPolicy' }],
        },
      });
    };

    const forbiddenStore = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: forbiddenFetch,
      clock,
      sleep: async (ms) => {
        forbiddenSleeps.push(ms);
      },
      budgetMs: 1000,
      initialBackoffMs: 200,
    });

    let forbiddenErr: unknown;
    try {
      await forbiddenStore.getQuota();
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(DriveStoreError);
    expect((forbiddenErr as DriveStoreError).code).toBe('forbidden');
    expect((forbiddenErr as DriveStoreError).status).toBe(403);
    expect(isDriveErrorStatus(forbiddenErr, 403)).toBe(true);
    expect(forbiddenCalls).toBe(1);
    expect(forbiddenSleeps).toHaveLength(0);
  });

  it('uses HTTP DELETE (not PATCH trashed) for deleteForever and reads meta/range/quota properly', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const fetchCalls: RecordedFetchCall[] = [];

    const mockFetch: FetchFn = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      fetchCalls.push({
        url,
        method,
        headers: normalizeHeaders(init?.headers),
        body: init?.body,
      });

      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 });
      }
      if (url === 'https://www.googleapis.com/drive/v3/files/file_123' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url === 'https://www.googleapis.com/drive/v3/files/file_123?fields=id,size,trashed,sha256Checksum') {
        return createJsonResponse(200, {
          id: 'file_123',
          size: '4096',
          trashed: false,
          sha256Checksum: 'abcd',
        });
      }
      if (url === 'https://www.googleapis.com/drive/v3/files/file_123?alt=media') {
        return new Response(Buffer.from('PARTIAL'), {
          status: 206,
          headers: { 'content-range': 'bytes 0-6/4096' },
        });
      }
      if (url === 'https://www.googleapis.com/drive/v3/about?fields=storageQuota') {
        return createJsonResponse(200, {
          storageQuota: { usage: '12345', limit: '999999' },
        });
      }
      throw new Error(`Unexpected URL: ${method} ${url}`);
    };

    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
    });

    const meta = await store.getMeta('file_123');
    expect(meta).toEqual({ id: 'file_123', size: 4096, trashed: false, sha256: 'abcd' });

    const range = await store.readRange('file_123', { start: 0, end: 16383 });
    expect(range.status).toBe(206);
    expect(range.headers['content-range']).toBe('bytes 0-6/4096');

    const quota = await store.getQuota();
    expect(quota).toEqual({ usage: 12345, limit: 999999 });

    await store.deleteForever('file_123');
    const deleteCalls = fetchCalls.filter((c) => c.url.endsWith('/files/file_123'));
    expect(deleteCalls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(deleteCalls.some((c) => c.method === 'PATCH')).toBe(false);
    const rangeCall = fetchCalls.find((c) => c.url.endsWith('?alt=media'));
    expect(rangeCall?.headers['range']).toBe('bytes=0-16383');
  });

  it('verifyUploaded deletes immediately once on size_mismatch, sha256_mismatch, sha256_null, and range_200, and never deletes on pass', async () => {
    expect(DRIVE_VERIFY_SHA256_MODE).toBe('required');
    const sampleBytes = Buffer.from('FAKE_VERIFY_PAYLOAD_BYTES');
    const expectedSha = createHash('sha256').update(sampleBytes).digest('hex');

    const failureCases: Array<{
      scenario: 'size_mismatch' | 'sha256_mismatch' | 'sha256_null' | 'range_200';
      expectedReason: string;
    }> = [
      { scenario: 'size_mismatch', expectedReason: 'size_mismatch' },
      { scenario: 'sha256_mismatch', expectedReason: 'sha256_mismatch' },
      { scenario: 'sha256_null', expectedReason: 'sha256_unavailable' },
      { scenario: 'range_200', expectedReason: 'range_not_206' },
    ];

    for (const testCase of failureCases) {
      const mock = new MockDriveStore({
        scenario: testCase.scenario,
        readFile: async () => sampleBytes,
      });
      const uploaded = await mock.uploadResumable('/tmp/verify.mp3', {
        name: 'verify.mp3',
        parentId: 'folder_1',
        description: 'verify test',
        mime: 'audio/mpeg',
      });

      const result = await verifyUploaded(mock, uploaded.id, {
        size: sampleBytes.byteLength,
        sha256: expectedSha,
      });

      expect(result, testCase.scenario).toEqual({
        ok: false,
        reason: testCase.expectedReason,
        deleted: true,
      });
      const deleteCalls = mock.calls.filter((c) => c.method === 'deleteForever');
      expect(deleteCalls, testCase.scenario).toHaveLength(1);
      expect(deleteCalls[0]?.args).toEqual([uploaded.id]);
      expect(mock.getStoredFileCount()).toBe(0);
    }

    // Passing scenario
    const okMock = new MockDriveStore({
      scenario: 'ok',
      readFile: async () => sampleBytes,
    });
    const okUploaded = await okMock.uploadResumable('/tmp/verify-ok.mp3', {
      name: 'verify-ok.mp3',
      parentId: 'folder_1',
      description: 'verify pass test',
      mime: 'audio/mpeg',
    });
    const okResult = await verifyUploaded(okMock, okUploaded.id, {
      size: sampleBytes.byteLength,
      sha256: expectedSha,
    });
    expect(okResult).toEqual({ ok: true });
    expect(okMock.calls.filter((c) => c.method === 'deleteForever')).toHaveLength(0);
    expect(okMock.calls.some((c) => (c.method as string).includes('permission'))).toBe(false);
  });

  it('contains zero occurrences of anyoneWithLink, permissions.create, permissions, anyone, or webViewLink across server/, spikes/, prompts/, and tests/', async () => {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const currentDir = path.dirname(selfPath);
    const repoRoot = path.resolve(currentDir, '../../..');
    const targetDirs = [
      path.join(repoRoot, 'server'),
      path.join(repoRoot, 'spikes'),
      path.join(repoRoot, 'prompts'),
      path.join(repoRoot, 'tests'),
    ];
    const forbiddenTerms = ['anyoneWithLink', 'permissions.create', 'permissions', 'anyone', 'webViewLink'];

    const scannedFiles: string[] = [];
    for (const dir of targetDirs) {
      const files = await listSourceFilesRecursive(dir);
      scannedFiles.push(...files.filter((filePath) => path.resolve(filePath) !== selfPath));
    }
    expect(scannedFiles.length).toBeGreaterThan(0);

    for (const filePath of scannedFiles) {
      const content = await fs.readFile(filePath, 'utf8');
      const lower = content.toLowerCase();
      for (const term of forbiddenTerms) {
        expect(lower, `${filePath} must not contain "${term}"`).not.toContain(term.toLowerCase());
      }
    }
  });

  it('listChildren follows nextPageToken and includes trashed files', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const listUrls: string[] = [];
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 });
      }
      listUrls.push(url);
      if (url.includes('pageToken=page-2')) {
        return createJsonResponse(200, {
          files: [{ id: 'trashed-1', name: '2026-12-03_call.mp3', size: '12', trashed: true }],
        });
      }
      return createJsonResponse(200, {
        nextPageToken: 'page-2',
        files: [{ id: 'live-1', name: '2026-12-03_live.mp3', size: '8', trashed: false }],
      });
    };
    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      sleep: async () => undefined,
    });
    const children = await store.listChildren('folder-1');
    expect(children).toEqual([
      { id: 'live-1', name: '2026-12-03_live.mp3', size: 8, trashed: false },
      { id: 'trashed-1', name: '2026-12-03_call.mp3', size: 12, trashed: true },
    ]);
    expect(listUrls).toHaveLength(2);
    expect(listUrls[1]).toContain('pageToken=page-2');
    expect(listUrls.every((url) => !decodeURIComponent(url).includes('trashed ='))).toBe(true);
  });


  it('listChildren throws when the page limit is exceeded instead of returning a partial list', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    let listCalls = 0;
    const mockFetch: FetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oauth2.googleapis.com/token') {
        return createJsonResponse(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 });
      }
      listCalls += 1;
      return createJsonResponse(200, {
        nextPageToken: `page-${listCalls + 1}`,
        files: [{ id: `f-${listCalls}`, name: '2026-12-03_x.mp3', size: '1', trashed: false }],
      });
    };
    const store = new GoogleDriveStore({
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      refreshToken: FAKE_REFRESH_TOKEN,
      fetch: mockFetch,
      clock,
      sleep: async () => undefined,
    });
    await expect(store.listChildren('folder-1')).rejects.toMatchObject({ code: 'api_error' });
    expect(listCalls).toBe(20);
  });

});
