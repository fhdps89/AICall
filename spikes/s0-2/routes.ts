import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Clock } from '../../server/adapters/clock.js';
import {
  DRIVE_VERIFY_SHA256_MODE,
  verifyUploaded,
} from '../../server/adapters/drive/googleDriveStore.js';
import {
  DriveStoreError,
  isDriveErrorStatus,
  type DriveState,
  type DriveStore,
} from '../../server/adapters/drive/types.js';
import { safeSecretEqual } from '../../server/lib/crypto.js';
import type { SpikeLogger } from '../s0-1/logger.js';

export const DRIVE_ROOT_FOLDER_NAME = '원콜V2';
export const DRIVE_LECTURES_FOLDER_NAME = 'lectures';
export const DRIVE_RECORDINGS_FOLDER_NAME = 'recordings';
export const PROBE_SYNTHETIC_BYTES = 1024;
export const ROUNDTRIP_SYNTHETIC_BYTES = 8_912_896; // 8.5 MiB
export const STREAM_TEST_SYNTHETIC_BYTES = 65_536; // 64 KiB
const STREAM_RANGE_END_BYTE = 16_383;

export interface SyntheticFileInfo {
  path: string;
  size: number;
  sha256: string;
}

export interface DriveSpikeDeps {
  driveStore: DriveStore;
  saveDriveState: (state: DriveState) => Promise<void>;
  clock: Clock;
  makeSyntheticFile: (bytes: number) => Promise<SyntheticFileInfo>;
  removeLocal: (filePath: string) => Promise<void>;
  existingLecturesFolderId?: string;
  log: SpikeLogger;
  internalSecret?: string;
  selfBaseUrl?: string;
  getSelfBaseUrl?: () => string;
  fetch?: typeof globalThis.fetch;
}

type AsyncRouteHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

function wrapAsyncRoute(
  deps: DriveSpikeDeps,
  errorEvent: string,
  handler: AsyncRouteHandler,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    void handler(req, res, next).catch((err: unknown) => {
      const errorClass = classifyRouteError(err);
      deps.log.error(errorEvent, { error_class: errorClass });
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error_class: errorClass });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  };
}

function parseRangeHeader(rangeHeader: string | undefined): { start: number; end: number } | null {
  if (!rangeHeader || rangeHeader.trim().length === 0) {
    return { start: 0, end: STREAM_RANGE_END_BYTE };
  }
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = match[2] && match[2].length > 0 ? Number(match[2]) : start + STREAM_RANGE_END_BYTE;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  return { start, end };
}

function classifyRouteError(err: unknown): string {
  if (err instanceof DriveStoreError) {
    return err.code;
  }
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.status === 'number') {
      return `HTTP_${rec.status}`;
    }
    if (typeof rec.name === 'string' && rec.name.length > 0) {
      return rec.name;
    }
  }
  return 'UNKNOWN_ERROR';
}

async function removeLocalQuietly(deps: DriveSpikeDeps, filePath: string): Promise<void> {
  try {
    await deps.removeLocal(filePath);
  } catch (err) {
    deps.log.warn('spike_drive_remove_local_failed', { error_class: classifyRouteError(err) });
  }
}

async function ensureAppDriveFolders(
  driveStore: DriveStore,
  includeLectures: boolean,
): Promise<{ rootId: string; lecturesId: string | null; recordingsId: string }> {
  const rootId = await driveStore.ensureFolder(DRIVE_ROOT_FOLDER_NAME, null);
  const lecturesId = includeLectures
    ? await driveStore.ensureFolder(DRIVE_LECTURES_FOLDER_NAME, rootId)
    : null;
  const recordingsId = await driveStore.ensureFolder(DRIVE_RECORDINGS_FOLDER_NAME, rootId);
  return { rootId, lecturesId, recordingsId };
}

/**
 * Registers S0-2 Drive verification spike endpoints under /internal/spike/drive/*.
 * Enforces X-Internal-Secret with constant-time comparison and 404 fail-closed responses.
 */
export function registerDriveSpikeRoutes(app: Express, deps: DriveSpikeDeps): void {
  const router = express.Router();
  const allowedProxyFileIds = new Set<string>();

  router.use((req: Request, res: Response, next: NextFunction) => {
    const expectedSecret = deps.internalSecret ?? '';
    const providedSecret = req.header('x-internal-secret');
    if (!safeSecretEqual(providedSecret, expectedSecret)) {
      deps.log.warn('spike_drive_auth_rejected', { method: req.method, path: req.originalUrl });
      res.status(404).end();
      return;
    }
    next();
  });

  router.post(
    '/probe-existing',
    wrapAsyncRoute(deps, 'spike_drive_probe_existing_failed', async (_req: Request, res: Response) => {
      const startMs = deps.clock.now().getTime();
      const existingId = deps.existingLecturesFolderId?.trim();

      if (!existingId) {
        try {
          const folders = await ensureAppDriveFolders(deps.driveStore, true);
          await deps.saveDriveState({
            root_id: folders.rootId,
            lectures_id: folders.lecturesId ?? '',
            recordings_id: folders.recordingsId,
            user_folders: {},
            updated_at: deps.clock.now().toISOString(),
          });
          const ms = Math.max(0, deps.clock.now().getTime() - startMs);
          deps.log.info('spike_drive_probe_existing', {
            existing_access: 'not_configured',
            state_saved: true,
            ms,
          });
          res.status(200).json({ existing_access: 'not_configured', state_saved: true, ms });
        } catch (err) {
          const errorClass = classifyRouteError(err);
          deps.log.error('spike_drive_probe_existing_failed', { error_class: errorClass });
          res.status(500).json({ ok: false, error_class: errorClass });
        }
        return;
      }

      let synth: SyntheticFileInfo | null = null;
      try {
        synth = await deps.makeSyntheticFile(PROBE_SYNTHETIC_BYTES);
        let existingAccess: 'ok' | '403' | '404';
        let uploadedId: string | null = null;

        try {
          const uploaded = await deps.driveStore.uploadResumable(synth.path, {
            name: `probe_${deps.clock.now().getTime()}.mp3`,
            parentId: existingId,
            description: `s0-2 probe size=${synth.size} sha256=${synth.sha256}`,
            mime: 'audio/mpeg',
          });
          uploadedId = uploaded.id;
          existingAccess = 'ok';
        } catch (err) {
          if (isDriveErrorStatus(err, 403)) {
            existingAccess = '403';
          } else if (isDriveErrorStatus(err, 404)) {
            existingAccess = '404';
          } else {
            throw err;
          }
        }

        if (existingAccess === 'ok' && uploadedId !== null) {
          await deps.driveStore.deleteForever(uploadedId);
          const folders = await ensureAppDriveFolders(deps.driveStore, false);
          await deps.saveDriveState({
            root_id: folders.rootId,
            lectures_id: existingId,
            recordings_id: folders.recordingsId,
            user_folders: {},
            updated_at: deps.clock.now().toISOString(),
          });
        } else {
          const folders = await ensureAppDriveFolders(deps.driveStore, true);
          await deps.saveDriveState({
            root_id: folders.rootId,
            lectures_id: folders.lecturesId ?? '',
            recordings_id: folders.recordingsId,
            user_folders: {},
            updated_at: deps.clock.now().toISOString(),
          });
        }

        const ms = Math.max(0, deps.clock.now().getTime() - startMs);
        deps.log.info('spike_drive_probe_existing', {
          existing_access: existingAccess,
          state_saved: true,
          ms,
        });
        res.status(200).json({ existing_access: existingAccess, state_saved: true, ms });
      } catch (err) {
        const errorClass = classifyRouteError(err);
        deps.log.error('spike_drive_probe_existing_failed', { error_class: errorClass });
        res.status(500).json({ ok: false, error_class: errorClass });
      } finally {
        if (synth) {
          await removeLocalQuietly(deps, synth.path);
        }
      }
    }),
  );

  router.post(
    '/roundtrip',
    wrapAsyncRoute(deps, 'spike_drive_roundtrip_failed', async (_req: Request, res: Response) => {
      const totalStartMs = deps.clock.now().getTime();
      let synth: SyntheticFileInfo | null = null;

      try {
        synth = await deps.makeSyntheticFile(ROUNDTRIP_SYNTHETIC_BYTES);
        const rootId = await deps.driveStore.ensureFolder(DRIVE_ROOT_FOLDER_NAME, null);
        const parentId = await deps.driveStore.ensureFolder(DRIVE_LECTURES_FOLDER_NAME, rootId);

        const uploadStartMs = deps.clock.now().getTime();
        const uploaded = await deps.driveStore.uploadResumable(synth.path, {
          name: `roundtrip_${uploadStartMs}.mp3`,
          parentId,
          description: `s0-2 roundtrip size=${synth.size} sha256=${synth.sha256}`,
          mime: 'audio/mpeg',
        });
        const uploadMs = Math.max(0, deps.clock.now().getTime() - uploadStartMs);

        const verifyStartMs = deps.clock.now().getTime();
        const verifyResult = await verifyUploaded(deps.driveStore, uploaded.id, {
          size: synth.size,
          sha256: synth.sha256,
        });
        const verifyMs = Math.max(0, deps.clock.now().getTime() - verifyStartMs);

        if (!verifyResult.ok) {
          const totalMs = Math.max(0, deps.clock.now().getTime() - totalStartMs);
          deps.log.warn('spike_drive_roundtrip_verify_failed', {
            reason: verifyResult.reason,
            deleted: verifyResult.deleted,
            total_ms: totalMs,
          });
          res.status(200).json({
            ok: false,
            reason: verifyResult.reason,
            deleted: verifyResult.deleted,
            bytes: synth.size,
            sha256_mode: DRIVE_VERIFY_SHA256_MODE,
            timings_ms: {
              upload_ms: uploadMs,
              verify_ms: verifyMs,
              delete_ms: 0,
              confirm_delete_ms: 0,
              total_ms: totalMs,
            },
          });
          return;
        }

        const deleteStartMs = deps.clock.now().getTime();
        await deps.driveStore.deleteForever(uploaded.id);
        const deleteMs = Math.max(0, deps.clock.now().getTime() - deleteStartMs);

        const confirmStartMs = deps.clock.now().getTime();
        let deleteConfirmed = false;
        try {
          await deps.driveStore.getMeta(uploaded.id);
          deleteConfirmed = false;
        } catch (err) {
          if (isDriveErrorStatus(err, 404)) {
            deleteConfirmed = true;
          } else {
            throw err;
          }
        }
        const confirmDeleteMs = Math.max(0, deps.clock.now().getTime() - confirmStartMs);
        const totalMs = Math.max(0, deps.clock.now().getTime() - totalStartMs);

        deps.log.info('spike_drive_roundtrip_ok', {
          bytes: synth.size,
          delete_confirmed: deleteConfirmed,
          total_ms: totalMs,
        });
        res.status(200).json({
          ok: deleteConfirmed,
          bytes: synth.size,
          sha256_mode: DRIVE_VERIFY_SHA256_MODE,
          deleted: true,
          delete_confirmed: deleteConfirmed,
          timings_ms: {
            upload_ms: uploadMs,
            verify_ms: verifyMs,
            delete_ms: deleteMs,
            confirm_delete_ms: confirmDeleteMs,
            total_ms: totalMs,
          },
        });
      } catch (err) {
        const errorClass = classifyRouteError(err);
        deps.log.error('spike_drive_roundtrip_failed', { error_class: errorClass });
        res.status(500).json({ ok: false, error_class: errorClass });
      } finally {
        if (synth) {
          await removeLocalQuietly(deps, synth.path);
        }
      }
    }),
  );

  router.get(
    '/quota',
    wrapAsyncRoute(deps, 'spike_drive_quota_failed', async (_req: Request, res: Response) => {
      const startMs = deps.clock.now().getTime();
      try {
        const quota = await deps.driveStore.getQuota();
        const ms = Math.max(0, deps.clock.now().getTime() - startMs);
        deps.log.info('spike_drive_quota_ok', {
          usage: quota.usage,
          limit: quota.limit,
          ms,
        });
        res.status(200).json({
          ok: true,
          usage: quota.usage,
          limit: quota.limit,
          ms,
        });
      } catch (err) {
        const ms = Math.max(0, deps.clock.now().getTime() - startMs);
        const errorClass = classifyRouteError(err);
        const status = err instanceof DriveStoreError ? err.status : null;
        deps.log.warn('spike_drive_quota_failed', {
          error_class: errorClass,
          status,
          ms,
        });
        res.status(200).json({
          ok: false,
          error_class: errorClass,
          status,
          ms,
        });
      }
    }),
  );

  router.get(
    '/proxy/:fileId',
    wrapAsyncRoute(deps, 'spike_drive_proxy_failed', async (req: Request, res: Response) => {
      const fileId = typeof req.params.fileId === 'string' ? req.params.fileId.trim() : '';
      if (!fileId || !allowedProxyFileIds.has(fileId)) {
        res.status(404).end();
        return;
      }

      const range = parseRangeHeader(req.header('range'));
      if (!range) {
        res.status(416).json({ ok: false, error_class: 'INVALID_RANGE' });
        return;
      }

      let rangeRes: { status: number; body: NodeJS.ReadableStream; headers: Record<string, string> };
      try {
        rangeRes = await deps.driveStore.readRange(fileId, range);
      } catch (err) {
        const errorClass = classifyRouteError(err);
        const status = err instanceof DriveStoreError && err.status !== null ? err.status : 500;
        deps.log.warn('spike_drive_proxy_read_failed', { error_class: errorClass, status });
        res.status(status).json({ ok: false, error_class: errorClass });
        return;
      }

      res.status(rangeRes.status);
      const forwardHeaderNames = [
        'content-type',
        'content-range',
        'content-length',
        'accept-ranges',
        'etag',
      ] as const;
      for (const headerName of forwardHeaderNames) {
        const value = rangeRes.headers[headerName];
        if (typeof value === 'string' && value.length > 0) {
          res.setHeader(headerName, value);
        }
      }
      res.setHeader('Cache-Control', 'no-store');

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: unknown): void => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        };
        const destroyable = rangeRes.body as { destroy?: () => void };
        res.once('close', () => {
          if (!res.writableFinished && typeof destroyable.destroy === 'function') {
            destroyable.destroy();
          }
          finish();
        });
        rangeRes.body.once('error', (err) => finish(err));
        res.once('finish', () => finish());
        res.once('error', (err) => finish(err));
        rangeRes.body.pipe(res);
      });
    }),
  );

  router.post(
    '/stream-test',
    wrapAsyncRoute(deps, 'spike_drive_stream_test_failed', async (_req: Request, res: Response) => {
      const totalStartMs = deps.clock.now().getTime();
      let synth: SyntheticFileInfo | null = null;

      try {
        const targetBaseUrl = (deps.getSelfBaseUrl?.() ?? deps.selfBaseUrl ?? '').trim().replace(/\/+$/, '');
        if (!targetBaseUrl) {
          throw Object.assign(new Error('Drive spike selfBaseUrl is not configured'), {
            code: 'SELF_BASE_URL_MISSING',
          });
        }

        synth = await deps.makeSyntheticFile(STREAM_TEST_SYNTHETIC_BYTES);
        const rootId = await deps.driveStore.ensureFolder(DRIVE_ROOT_FOLDER_NAME, null);
        const parentId = await deps.driveStore.ensureFolder(DRIVE_LECTURES_FOLDER_NAME, rootId);

        const uploaded = await deps.driveStore.uploadResumable(synth.path, {
          name: `stream_${deps.clock.now().getTime()}.mp3`,
          parentId,
          description: `s0-2 stream test size=${synth.size} sha256=${synth.sha256}`,
          mime: 'audio/mpeg',
        });

        let rangeStatus = 0;
        let bytesRead = 0;
        let firstByteMs: number | null = null;
        let deleted = false;

        allowedProxyFileIds.add(uploaded.id);
        try {
          const fetchFn = deps.fetch ?? globalThis.fetch;
          const proxyUrl = `${targetBaseUrl}/internal/spike/drive/proxy/${encodeURIComponent(uploaded.id)}`;
          const rangeStartMs = deps.clock.now().getTime();
          const proxyRes = await fetchFn(proxyUrl, {
            method: 'GET',
            headers: {
              'X-Internal-Secret': deps.internalSecret ?? '',
              Range: `bytes=0-${STREAM_RANGE_END_BYTE}`,
            },
          });
          rangeStatus = proxyRes.status;
          if (proxyRes.body) {
            const reader = proxyRes.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (value.byteLength > 0) {
                if (firstByteMs === null) {
                  firstByteMs = Math.max(0, deps.clock.now().getTime() - rangeStartMs);
                }
                bytesRead += value.byteLength;
              }
            }
          }
        } finally {
          try {
            await deps.driveStore.deleteForever(uploaded.id);
            deleted = true;
          } finally {
            allowedProxyFileIds.delete(uploaded.id);
          }
        }

        const totalMs = Math.max(0, deps.clock.now().getTime() - totalStartMs);
        deps.log.info('spike_drive_stream_test', {
          status: rangeStatus,
          bytes_read: bytesRead,
          first_byte_ms: firstByteMs,
          deleted,
          total_ms: totalMs,
        });
        res.status(200).json({
          ok: rangeStatus === 206 && bytesRead > 0,
          status: rangeStatus,
          bytes_read: bytesRead,
          first_byte_ms: firstByteMs,
          deleted,
          total_ms: totalMs,
        });
      } catch (err) {
        const errorClass = classifyRouteError(err);
        deps.log.error('spike_drive_stream_test_failed', { error_class: errorClass });
        res.status(500).json({ ok: false, error_class: errorClass });
      } finally {
        if (synth) {
          await removeLocalQuietly(deps, synth.path);
        }
      }
    }),
  );

  app.use('/internal/spike/drive', router);
}
