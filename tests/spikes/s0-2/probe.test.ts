import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import type { DriveState } from '../../../server/adapters/drive/types.js';
import { MockDriveStore } from '../../../server/adapters/mock/mockDriveStore.js';
import { createSpikeLogger } from '../../../spikes/s0-1/logger.js';
import {
  registerDriveSpikeRoutes,
  ROUNDTRIP_SYNTHETIC_BYTES,
  type DriveSpikeDeps,
} from '../../../spikes/s0-2/routes.js';

const FAKE_INTERNAL_SECRET = 'FAKE_INTERNAL_SECRET_S0_2_TEST_32B';
const FAKE_EXISTING_FOLDER_ID = 'FAKE_EXISTING_LECTURES_FOLDER_ID';

interface RunningProbeServer {
  baseUrl: string;
  close: () => Promise<void>;
  logLines: string[];
  savedStates: DriveState[];
  removedPaths: string[];
  createdSyntheticBytes: number[];
  mockDrive: MockDriveStore;
}

function makePatternBuffer(bytes: number): Buffer {
  // For large synthetic files (e.g. 8.5 MiB), keep fast deterministic generation in memory
  const buf = Buffer.alloc(bytes, 0x5a);
  if (bytes >= 4) {
    buf.writeUInt32BE(bytes, 0);
  }
  return buf;
}

async function startDriveSpikeTestServer(options: {
  mockDrive?: MockDriveStore;
  existingLecturesFolderId?: string;
  makeSyntheticFile?: DriveSpikeDeps['makeSyntheticFile'];
  fetch?: DriveSpikeDeps['fetch'];
} = {}): Promise<RunningProbeServer> {
  const clock = new FixedClock('2026-12-03T01:00:00.000Z');
  const logLines: string[] = [];
  const log = createSpikeLogger(clock, (line) => logLines.push(line));
  const savedStates: DriveState[] = [];
  const removedPaths: string[] = [];
  const createdSyntheticBytes: number[] = [];
  const syntheticBuffers = new Map<string, Buffer>();

  const mockDrive =
    options.mockDrive ??
    new MockDriveStore({
      readFile: async (filePath) => {
        const buf = syntheticBuffers.get(filePath);
        if (!buf) {
          throw new Error(`Missing synthetic buffer for ${filePath}`);
        }
        return buf;
      },
    });

  let synthSeq = 0;
  let boundBaseUrl = '';
  const app = express();
  const defaultMakeSyntheticFile: DriveSpikeDeps['makeSyntheticFile'] = async (bytes) => {
    synthSeq += 1;
    createdSyntheticBytes.push(bytes);
    const fakePath = `/tmp/FAKE_SYNTH_${synthSeq}_${bytes}.mp3`;
    const buf = makePatternBuffer(bytes);
    syntheticBuffers.set(fakePath, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    return { path: fakePath, size: bytes, sha256 };
  };

  const deps: DriveSpikeDeps = {
    driveStore: mockDrive,
    saveDriveState: async (state) => {
      savedStates.push(state);
    },
    clock,
    makeSyntheticFile: options.makeSyntheticFile ?? defaultMakeSyntheticFile,
    removeLocal: async (filePath) => {
      removedPaths.push(filePath);
      syntheticBuffers.delete(filePath);
    },
    existingLecturesFolderId: options.existingLecturesFolderId,
    log,
    internalSecret: FAKE_INTERNAL_SECRET,
    getSelfBaseUrl: () => boundBaseUrl,
    fetch: options.fetch,
  };

  registerDriveSpikeRoutes(app, deps);
  app.use((_req, res) => {
    res.status(404).end();
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  boundBaseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl: boundBaseUrl,
    logLines,
    savedStates,
    removedPaths,
    createdSyntheticBytes,
    mockDrive,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('spikes/s0-2/routes', () => {
  const servers: RunningProbeServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  it('returns 404 with empty body on all 5 drive routes when X-Internal-Secret is missing or wrong', async () => {
    const srv = await startDriveSpikeTestServer();
    servers.push(srv);

    const routes: Array<{ method: 'GET' | 'POST'; path: string }> = [
      { method: 'POST', path: '/internal/spike/drive/probe-existing' },
      { method: 'POST', path: '/internal/spike/drive/roundtrip' },
      { method: 'GET', path: '/internal/spike/drive/quota' },
      { method: 'GET', path: '/internal/spike/drive/proxy/file_123' },
      { method: 'POST', path: '/internal/spike/drive/stream-test' },
    ];

    const badHeaders: Array<Record<string, string>> = [
      {},
      { 'X-Internal-Secret': 'FAKE_WRONG_SECRET' },
      { 'X-Internal-Secret': FAKE_INTERNAL_SECRET.replace('2', '3') },
    ];

    for (const route of routes) {
      for (const headers of badHeaders) {
        const res = await fetch(`${srv.baseUrl}${route.path}`, {
          method: route.method,
          headers,
        });
        const body = await res.text();
        expect(res.status, `${route.method} ${route.path}`).toBe(404);
        expect(body).toBe('');
      }
    }

    expect(srv.mockDrive.calls).toHaveLength(0);
    expect(srv.savedStates).toHaveLength(0);
  });

  it.each([403, 404] as const)(
    'on %s from existing folder, creates 3 new folders, saves DriveState once, and never calls existing folder ID again',
    async (status) => {
      const mockDrive = new MockDriveStore({
        createError: status,
        readFile: async () => makePatternBuffer(1024),
      });

      const srv = await startDriveSpikeTestServer({
        mockDrive,
        existingLecturesFolderId: FAKE_EXISTING_FOLDER_ID,
      });
      servers.push(srv);

      const res = await fetch(`${srv.baseUrl}/internal/spike/drive/probe-existing`, {
        method: 'POST',
        headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      const json = JSON.parse(text) as { existing_access: string; state_saved: boolean; ms: number };
      expect(json.existing_access).toBe(String(status));
      expect(json.state_saved).toBe(true);
      expect(typeof json.ms).toBe('number');

      // 1st call was uploadResumable targeting existing folder; 0 calls using existing folder ID afterwards
      const callsWithExistingId = srv.mockDrive.calls.filter((c) =>
        JSON.stringify(c.args).includes(FAKE_EXISTING_FOLDER_ID),
      );
      expect(callsWithExistingId).toHaveLength(1);
      expect(callsWithExistingId[0]?.method).toBe('uploadResumable');
      expect(srv.mockDrive.calls[0]).toBe(callsWithExistingId[0]);

      const ensureFolderCalls = srv.mockDrive.calls.filter((c) => c.method === 'ensureFolder');
      expect(ensureFolderCalls).toHaveLength(3);
      expect(ensureFolderCalls.map((c) => c.args[0])).toEqual(['원콜V2', 'lectures', 'recordings']);
      for (const call of ensureFolderCalls) {
        expect(call.args[1]).not.toBe(FAKE_EXISTING_FOLDER_ID);
      }

      expect(srv.savedStates).toHaveLength(1);
      expect(srv.savedStates[0]?.lectures_id).not.toBe(FAKE_EXISTING_FOLDER_ID);
      expect(srv.removedPaths).toHaveLength(1);
      for (const line of [...srv.logLines, text]) {
        expect(line).not.toContain(FAKE_INTERNAL_SECRET);
      }
    },
  );

  it('on ok from existing folder, saves existing lectures_id and deletes the probe file forever once', async () => {
    const srv = await startDriveSpikeTestServer({
      existingLecturesFolderId: FAKE_EXISTING_FOLDER_ID,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/drive/probe-existing`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    const json = JSON.parse(text) as { existing_access: string; state_saved: boolean };
    expect(json.existing_access).toBe('ok');
    expect(json.state_saved).toBe(true);

    expect(srv.mockDrive.calls.filter((c) => c.method === 'deleteForever')).toHaveLength(1);
    expect(srv.mockDrive.getStoredFileCount()).toBe(0);

    const ensureFolderCalls = srv.mockDrive.calls.filter((c) => c.method === 'ensureFolder');
    expect(ensureFolderCalls.map((c) => c.args[0])).toEqual(['원콜V2', 'recordings']);
    expect(srv.savedStates).toHaveLength(1);
    expect(srv.savedStates[0]?.lectures_id).toBe(FAKE_EXISTING_FOLDER_ID);
    expect(srv.removedPaths).toHaveLength(1);
  });

  it('returns existing_access=not_configured when existingLecturesFolderId is unset and creates 3 new folders', async () => {
    const srv = await startDriveSpikeTestServer({
      existingLecturesFolderId: undefined,
    });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/drive/probe-existing`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { existing_access: string; state_saved: boolean };
    expect(json.existing_access).toBe('not_configured');
    expect(json.state_saved).toBe(true);
    expect(srv.mockDrive.calls.filter((c) => c.method === 'uploadResumable')).toHaveLength(0);
    expect(srv.mockDrive.calls.filter((c) => c.method === 'ensureFolder')).toHaveLength(3);
    expect(srv.savedStates).toHaveLength(1);
  });

  it('runs 8.5MB roundtrip, returns step timings_ms, verifies deletion, and removes local temp file', async () => {
    const srv = await startDriveSpikeTestServer();
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/drive/roundtrip`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    const json = JSON.parse(text) as {
      ok: boolean;
      bytes: number;
      deleted: boolean;
      delete_confirmed: boolean;
      timings_ms: {
        upload_ms: number;
        verify_ms: number;
        delete_ms: number;
        confirm_delete_ms: number;
        total_ms: number;
      };
    };

    expect(json.ok).toBe(true);
    expect(json.bytes).toBe(ROUNDTRIP_SYNTHETIC_BYTES);
    expect(srv.createdSyntheticBytes).toEqual([ROUNDTRIP_SYNTHETIC_BYTES]);
    expect(json.deleted).toBe(true);
    expect(json.delete_confirmed).toBe(true);
    expect(typeof json.timings_ms.upload_ms).toBe('number');
    expect(typeof json.timings_ms.verify_ms).toBe('number');
    expect(typeof json.timings_ms.delete_ms).toBe('number');
    expect(typeof json.timings_ms.confirm_delete_ms).toBe('number');
    expect(typeof json.timings_ms.total_ms).toBe('number');
    expect(srv.mockDrive.getStoredFileCount()).toBe(0);
    expect(srv.removedPaths).toHaveLength(1);
  });

  it('cleans up Drive file once and removes local file when roundtrip verification fails', async () => {
    const mockDrive = new MockDriveStore({
      scenario: 'sha256_mismatch',
      readFile: async () => makePatternBuffer(ROUNDTRIP_SYNTHETIC_BYTES),
    });
    const srv = await startDriveSpikeTestServer({ mockDrive });
    servers.push(srv);

    const res = await fetch(`${srv.baseUrl}/internal/spike/drive/roundtrip`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; reason: string; deleted: boolean };
    expect(json.ok).toBe(false);
    expect(json.reason).toBe('sha256_mismatch');
    expect(json.deleted).toBe(true);
    expect(srv.mockDrive.calls.filter((c) => c.method === 'deleteForever')).toHaveLength(1);
    expect(srv.mockDrive.getStoredFileCount()).toBe(0);
    expect(srv.removedPaths).toHaveLength(1);
  });

  it('returns quota with zero Drive writes and routes stream-test through the HTTP Range proxy', async () => {
    const proxiedRequests: Array<{ url: string; range: string | null }> = [];
    const srv = await startDriveSpikeTestServer({
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        proxiedRequests.push({ url, range: headers.get('range') });
        return globalThis.fetch(input, init);
      },
    });
    servers.push(srv);

    const quotaRes = await fetch(`${srv.baseUrl}/internal/spike/drive/quota`, {
      method: 'GET',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(quotaRes.status).toBe(200);
    const quotaJson = (await quotaRes.json()) as { ok: boolean; usage: number; limit: number | null };
    expect(quotaJson.ok).toBe(true);
    expect(quotaJson.usage).toBe(1024);
    expect(srv.mockDrive.calls.map((c) => c.method)).toEqual(['getQuota']);

    const streamRes = await fetch(`${srv.baseUrl}/internal/spike/drive/stream-test`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(streamRes.status).toBe(200);
    const streamJson = (await streamRes.json()) as {
      ok: boolean;
      status: number;
      bytes_read: number;
      first_byte_ms: number;
      deleted: boolean;
    };
    expect(streamJson.ok).toBe(true);
    expect(streamJson.status).toBe(206);
    expect(streamJson.bytes_read).toBe(16_384);
    expect(typeof streamJson.first_byte_ms).toBe('number');
    expect(streamJson.deleted).toBe(true);
    expect(proxiedRequests).toHaveLength(1);
    expect(proxiedRequests[0]?.url).toContain(`${srv.baseUrl}/internal/spike/drive/proxy/`);
    expect(proxiedRequests[0]?.range).toBe('bytes=0-16383');
    expect(srv.mockDrive.getStoredFileCount()).toBe(0);
    expect(srv.removedPaths).toHaveLength(1);
  });

  it('rejects proxy/:fileId outside active stream-test with 404 (empty body, 0 readRange calls) and allows it only during stream-test', async () => {
    const payload = makePatternBuffer(64);
    const mockDrive = new MockDriveStore({
      readFile: async () => payload,
    });
    const preUploaded = await mockDrive.uploadResumable('/tmp/FAKE_proxy_outside.mp3', {
      name: 'proxy_outside.mp3',
      parentId: 'folder_1',
      description: 'outside proxy scope',
      mime: 'audio/mpeg',
    });
    mockDrive.calls.length = 0;

    let observedProxyUrl = '';
    let customSliceStatus = 0;
    let customSliceBody: Buffer = Buffer.alloc(0);
    let customContentType: string | null = null;
    let customContentRange: string | null = null;
    let customContentLength: string | null = null;
    let readRangeMethodsDuringCustomGet: string[] = [];

    const srv = await startDriveSpikeTestServer({
      mockDrive,
      fetch: async (input, init) => {
        observedProxyUrl = typeof input === 'string' ? input : input.toString();
        const callsBeforeGet = mockDrive.calls.length;
        const customRes = await globalThis.fetch(observedProxyUrl, {
          method: 'GET',
          headers: {
            'X-Internal-Secret': FAKE_INTERNAL_SECRET,
            Range: 'bytes=4-15',
          },
        });
        customSliceStatus = customRes.status;
        customContentType = customRes.headers.get('content-type');
        customContentRange = customRes.headers.get('content-range');
        customContentLength = customRes.headers.get('content-length');
        customSliceBody = Buffer.from(await customRes.arrayBuffer());
        readRangeMethodsDuringCustomGet = mockDrive.calls
          .slice(callsBeforeGet)
          .map((c) => c.method);
        return globalThis.fetch(input, init);
      },
    });
    servers.push(srv);

    // 1) File ID not in allowed Set (even if it exists in Drive) -> 404 with empty body, 0 readRange calls
    const unlistedRes = await fetch(`${srv.baseUrl}/internal/spike/drive/proxy/${preUploaded.id}`, {
      method: 'GET',
      headers: {
        'X-Internal-Secret': FAKE_INTERNAL_SECRET,
        Range: 'bytes=0-15',
      },
    });
    expect(unlistedRes.status).toBe(404);
    expect(await unlistedRes.text()).toBe('');
    expect(mockDrive.calls.filter((c) => c.method === 'readRange')).toHaveLength(0);

    // 2) Unknown file ID -> 404 with empty body, 0 readRange calls
    const unknownRes = await fetch(`${srv.baseUrl}/internal/spike/drive/proxy/unknown_file_id`, {
      method: 'GET',
      headers: {
        'X-Internal-Secret': FAKE_INTERNAL_SECRET,
      },
    });
    expect(unknownRes.status).toBe(404);
    expect(await unknownRes.text()).toBe('');
    expect(mockDrive.calls.filter((c) => c.method === 'readRange')).toHaveLength(0);

    // 3) During stream-test, the uploaded file ID is allowed -> 206 Range streaming works with zero Drive writes
    const streamRes = await fetch(`${srv.baseUrl}/internal/spike/drive/stream-test`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(streamRes.status).toBe(200);
    expect(customSliceStatus).toBe(206);
    expect(customContentType).toBe('audio/mpeg');
    expect(customContentRange).toBe('bytes 4-15/64');
    expect(customContentLength).toBe('12');
    expect(customSliceBody).toHaveLength(12);
    expect(readRangeMethodsDuringCustomGet).toEqual(['readRange']);

    // 4) After stream-test deletes the file, the same proxy URL is rejected with 404 and 0 readRange calls
    const callsAfterStreamTest = mockDrive.calls.length;
    const postDeleteRes = await fetch(observedProxyUrl, {
      method: 'GET',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(postDeleteRes.status).toBe(404);
    expect(await postDeleteRes.text()).toBe('');
    expect(mockDrive.calls.slice(callsAfterStreamTest)).toHaveLength(0);
  });

  it('reports first_byte_ms as null (not 0) when stream-test receives 0 bytes from proxy', async () => {
    const srv = await startDriveSpikeTestServer({
      fetch: async () => new Response(new Uint8Array(0), { status: 206 }),
    });
    servers.push(srv);

    const streamRes = await fetch(`${srv.baseUrl}/internal/spike/drive/stream-test`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(streamRes.status).toBe(200);
    const json = (await streamRes.json()) as {
      ok: boolean;
      status: number;
      bytes_read: number;
      first_byte_ms: number | null;
      deleted: boolean;
    };
    expect(json.ok).toBe(false);
    expect(json.status).toBe(206);
    expect(json.bytes_read).toBe(0);
    expect(json.first_byte_ms).toBeNull();
    expect(json.deleted).toBe(true);
    expect(srv.mockDrive.getStoredFileCount()).toBe(0);
  });

  it('returns 500 error_class when makeSyntheticFile throws and continues serving subsequent requests', async () => {
    let callCount = 0;
    const srv = await startDriveSpikeTestServer({
      makeSyntheticFile: async () => {
        callCount += 1;
        throw Object.assign(new Error('disk full secret details'), { code: 'ENOSPC' });
      },
    });
    servers.push(srv);

    const failRes = await fetch(`${srv.baseUrl}/internal/spike/drive/roundtrip`, {
      method: 'POST',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    const failText = await failRes.text();
    expect(failRes.status).toBe(500);
    expect(failText).not.toContain('disk full secret details');
    expect(JSON.parse(failText)).toEqual({ ok: false, error_class: 'ENOSPC' });
    expect(callCount).toBe(1);

    // Server remains alive and serves subsequent requests normally
    const quotaRes = await fetch(`${srv.baseUrl}/internal/spike/drive/quota`, {
      method: 'GET',
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(quotaRes.status).toBe(200);
    const quotaJson = (await quotaRes.json()) as { ok: boolean; usage: number };
    expect(quotaJson.ok).toBe(true);
    expect(quotaJson.usage).toBe(1024);
  });

  it.each([
    { quotaError: 403 as const, expectedErrorClass: 'forbidden', expectedStatus: 403 },
    { quotaError: 401 as const, expectedErrorClass: 'auth_failed', expectedStatus: 401 },
  ])(
    'GET /internal/spike/drive/quota classifies $expectedStatus as $expectedErrorClass with zero Drive writes and no FAKE_ strings',
    async ({ quotaError, expectedErrorClass, expectedStatus }) => {
      const mockDrive = new MockDriveStore({ quotaError });
      const srv = await startDriveSpikeTestServer({ mockDrive });
      servers.push(srv);

      const res = await fetch(`${srv.baseUrl}/internal/spike/drive/quota`, {
        method: 'GET',
        headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toContain('FAKE_');

      const json = JSON.parse(text) as {
        ok: boolean;
        error_class: string;
        status: number | null;
        ms: number;
      };
      expect(json.ok).toBe(false);
      expect(json.error_class).toBe(expectedErrorClass);
      expect(json.status).toBe(expectedStatus);
      expect(typeof json.ms).toBe('number');

      const writeCalls = srv.mockDrive.calls.filter(
        (c) =>
          c.method === 'uploadResumable' ||
          c.method === 'ensureFolder' ||
          c.method === 'deleteForever',
      );
      expect(writeCalls).toHaveLength(0);
      expect(srv.mockDrive.calls.map((c) => c.method)).toEqual(['getQuota']);
    },
  );
});
