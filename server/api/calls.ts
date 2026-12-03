import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { InvalidTransitionError } from '../domain/stateMachines.js';
import { CallSessionSchema } from '../lib/schema/index.js';
import { MAX_CHUNK_BYTES } from '../modules/call/audioBuffer.js';
import type { CallService } from '../modules/call/callService.js';
import { loadCallDetail, loadPlayableRecording } from '../modules/call/detail.js';
import { callEngineUnavailable, callNotFound, chunkInvalid, chunkTooLarge, recordingUnavailable } from '../modules/call/errors.js';
import { callDocPath } from '../modules/call/paths.js';
import { MediaError } from '../modules/media/errors.js';
import { readPlaybackRange } from '../modules/media/proxy.js';
import { isUlid } from '../lib/ulid.js';
import { accountOf, requestDb, sessionOf } from './context.js';
import type { AppDeps } from './deps.js';
import { endProcessorFor } from './endProcessor.js';
import { validationFailed, wrap } from './errors.js';
import { requireConsent } from './middleware/consent.js';
import { log } from '../logger.js';

const EmptyBody = z.object({}).strict();
const EndBody = z.object({ reason: z.literal('user_hangup') }).strict();

/** `X-Chunk-Seq`·`X-Chunk-Frame-Bytes` 같은 헤더의 비음수 정수. */
function headerInt(req: Request, name: string): number | null {
  const raw = req.headers[name];
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : null;
}

/** 바이너리 본문 파서. 1MB를 넘으면 413 `CHUNK_TOO_LARGE`. */
const chunkBody: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  express.raw({ type: 'application/octet-stream', limit: MAX_CHUNK_BYTES })(req, res, (error?: unknown) => {
    const type = (error as { type?: unknown } | null)?.type;
    if (type === 'entity.too.large') {
      next(chunkTooLarge());
    } else {
      next(error);
    }
  });
};

function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number.parseInt(match[2] as string, 10);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(match[1] as string, 10);
    end = match[2] === '' ? size - 1 : Math.min(Number.parseInt(match[2] as string, 10), size - 1);
  }
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}

/**
 * 통화 API. 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다.
 *  - API-10 `POST /calls` `{}` → `201 {call_id}`: 403(동의 없음), 429 `CAP_CALL_SEC`, 503 `MAINTENANCE`. 시작 8회 429는 S5-3.
 *  - API-12 `POST /calls/:callId/end` `{reason:'user_hangup'}` → `200 {review:'reviewed'|'pending'}`: 404, 409.
 *  - API-13 `POST /calls/:callId/chunks`(바이너리 ≤1MB, `X-Chunk-Seq`) → 204: 404, 409(이미 복기됨), 413 `CHUNK_TOO_LARGE`. Firestore 쓰기 0.
 *  - API-14 `GET /calls/:callId` → `{session, transcript, recording}`: 404. 쓰기 0.
 *  - API-15 `GET /calls/:callId/recording`(Range) → 206 `audio/mpeg`: 404(미업로드·만료), 503. 쓰기 0.
 */
export function createCallsRouter(deps: AppDeps, calls: CallService | undefined): Router {
  const router = Router();
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };

  router.post(
    '/calls',
    requireConsent,
    wrap(async (req, res) => {
      if (!EmptyBody.safeParse(req.body ?? {}).success) {
        throw validationFailed();
      }
      if (!calls) {
        throw callEngineUnavailable();
      }
      const result = await calls.createCall(requestDb(res, deps.db), accountOf(res));
      res.status(201).json(result);
    }),
  );

  router.post(
    '/calls/:callId/end',
    requireConsent,
    wrap(async (req, res) => {
      const callId = String(req.params.callId);
      if (!EndBody.safeParse(req.body).success) {
        throw validationFailed();
      }
      const processor = endProcessorFor(deps);
      if (!processor) {
        throw callEngineUnavailable();
      }
      if (!isUlid(callId)) {
        throw callNotFound();
      }
      const review = await processor.endRequest(accountOf(res).uid, callId, calls);
      res.status(200).json({ review });
    }),
  );

  router.post(
    '/calls/:callId/chunks',
    chunkBody,
    wrap(async (req, res) => {
      const callId = String(req.params.callId);
      const audio = deps.audio;
      if (!audio) {
        throw callEngineUnavailable();
      }
      const uid = accountOf(res).uid;
      if (!isUlid(callId)) {
        throw callNotFound();
      }
      const body = req.body as unknown;
      const seq = headerInt(req, 'x-chunk-seq');
      const frameBytesHeader = req.headers['x-chunk-frame-bytes'];
      const frameBytes = frameBytesHeader === undefined ? 0 : headerInt(req, 'x-chunk-frame-bytes');
      if (!Buffer.isBuffer(body) || body.length === 0 || seq === null || seq > 0xffff_ffff || frameBytes === null) {
        throw chunkInvalid();
      }
      if (frameBytes !== 0 && (frameBytes % 2 !== 0 || frameBytes > body.length)) {
        throw chunkInvalid();
      }
      // 통화 문서는 세션 uid 아래에서만 읽는다(남의 call_id는 없는 것과 같은 404). 읽기만 한다.
      const data = await requestDb(res, deps.db).get(callDocPath(uid, callId));
      if (data === null) {
        throw callNotFound();
      }
      const status = CallSessionSchema.parse(data).status;
      if (status === 'reviewed' || status === 'failed') {
        throw new InvalidTransitionError('SM-1', status, 'reviewed');
      }
      await audio.forCall(callId).writeChunk(seq, frameBytes, body);
      res.status(204).end();
    }),
  );

  router.get(
    '/calls/:callId',
    wrap(async (req, res) => {
      const callId = String(req.params.callId);
      const detail = isUlid(callId) ? await loadCallDetail(requestDb(res, deps.db), sessionOf(res).uid, callId, deps.clock.now()) : null;
      if (detail === null) {
        throw callNotFound();
      }
      res.status(200).json(detail);
    }),
  );

  router.get(
    '/calls/:callId/recording',
    wrap(async (req, res) => {
      const callId = String(req.params.callId);
      const target = isUlid(callId) ? await loadPlayableRecording(requestDb(res, deps.db), sessionOf(res).uid, callId, deps.clock.now()) : null;
      if (target === null) {
        throw callNotFound();
      }
      const range = parseRange(req.headers.range, target.bytes);
      if (range === 'invalid') {
        res.status(416).set('Content-Range', `bytes */${target.bytes}`).set('Cache-Control', 'private, no-store').end();
        return;
      }
      const wanted = range ?? { start: 0, end: target.bytes - 1 };
      let playback;
      try {
        playback = await readPlaybackRange(
          { drive: deps.drive, clock: deps.clock, guard: deps.driveGuard, ...(deps.sink ? { sink: deps.sink } : {}) },
          target.fileId,
          wanted,
        );
      } catch (error) {
        if (error instanceof MediaError) {
          throw recordingUnavailable();
        }
        throw error;
      }
      res
        .status(range === null ? 200 : 206)
        .set({
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'private, no-store',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(wanted.end - wanted.start + 1),
          ...(range === null ? {} : { 'Content-Range': `bytes ${wanted.start}-${wanted.end}/${target.bytes}` }),
        });
      playback.body.on('error', () => {
        log({ stage: 'recording_stream', status: 'error' }, logOptions);
        res.destroy();
      });
      playback.body.pipe(res);
    }),
  );
  return router;
}
