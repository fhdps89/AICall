import { Router } from 'express';
import { z } from 'zod';
import type { LectureRegenerateResponse, LectureViewResponse } from '../../shared/types/api.js';
import type { KstDate } from '../../shared/types/common.js';
import { log } from '../logger.js';
import { LECTURE_RUN_BUDGET_MS } from '../config/caps.js';
import { KstDateSchema } from '../lib/schema/index.js';
import { kstDate } from '../lib/kstDate.js';
import { noteCap429 } from '../modules/caps/cap429.js';
import { capMessageKo } from '../modules/caps/errors.js';
import { isLectureEventKind, recordLectureEvent } from '../modules/lecture/events.js';
import { LectureRegenError, startRegeneration } from '../modules/lecture/regenerate.js';
import { runLectureJob } from '../modules/lecture/runner.js';
import { loadLectureView, loadPlayableLecture } from '../modules/lecture/view.js';
import { MediaError } from '../modules/media/errors.js';
import { readPlaybackRange } from '../modules/media/proxy.js';
import { parseRange } from '../modules/media/range.js';
import { accountOf, requestDb, sessionOf } from './context.js';
import type { AppDeps } from './deps.js';
import { ApiHttpError, notFound, validationFailed, wrap } from './errors.js';
import { lectureRunnerDeps } from './lectureDeps.js';

const RegenerateBody = z.object({ confirm: z.literal(true) }).strict();
const EmptyBody = z.object({}).strict();

const lectureNotFound = (): ApiHttpError => notFound('강의를 찾을 수 없어요.');
const lectureAudioUnavailable = (): ApiHttpError =>
  new ApiHttpError(503, 'DRIVE_UNAVAILABLE', '강의 음성을 지금은 불러올 수 없어요. 잠시 뒤 다시 시도해 주세요.');

/** 경로의 날짜. 형식이 틀리면 404(남의 것·없는 것과 구별하지 않는다). */
function dateParam(raw: unknown): KstDate {
  const date = KstDateSchema.safeParse(String(raw));
  if (!date.success) throw lectureNotFound();
  return date.data;
}

function mapRegenError(error: LectureRegenError): ApiHttpError {
  switch (error.code) {
    case 'NOT_TODAY':
      return new ApiHttpError(409, 'NOT_TODAY', '오늘 강의만 다시 만들 수 있어요.');
    case 'NOT_READY':
      return new ApiHttpError(409, 'NOT_READY', '강의를 만드는 중이에요. 잠시 뒤에 다시 시도해 주세요.');
    case 'CAP_LECTURE':
    case 'CAP_TTS':
      return new ApiHttpError(429, error.code, capMessageKo(error.code));
    case 'NOT_FOUND':
      return notFound('오늘 강의가 없어요.');
  }
}

/**
 * 강의 API(S4-1). 세션·CSRF·계정 로더 뒤에 /api 아래로 마운트한다. uid는 세션에서만 얻는다.
 *  - API-24 `POST /lectures/:date/regenerate` `{confirm:true}` → 잡 예산(240초) 안에 ready면 `200 {status:'ready'}`,
 *    아니면 `202 {status:'generating'}`(쿨다운·양보·리스 상실 포함). 동기 실행이 failed로 끝나면 503 `INTERNAL`.
 *    409 `NOT_TODAY`·`NOT_READY`, 404, 429 `CAP_LECTURE`·`CAP_TTS`, 503 `MAINTENANCE`(엔진 미설정).
 *  - API-22 `GET /lectures/:date` → `{status, playable, script_text?, quiz_items, version_no}`(S4-3). 쓰기 0, 잡 시작 0.
 *    강의가 없으면 `none`·`pending`만.
 *  - API-23 `GET /lectures/:date/audio` → 세션 쿠키 프록시로 드라이브 mp3를 재인코딩 없이 흘린다. `Range`면 206 + `Content-Range`,
 *    없으면 200 전체(S0-2). `Cache-Control: private, no-store`, `Accept-Ranges: bytes`. 재생할 수 없거나 없으면 404,
 *    드라이브 장애·인증 거부면 503 `DRIVE_UNAVAILABLE`(쓰기 0, 구조화 로그만. 감사·경보는 다음 `media/run`·프리플라이트).
 *    응답 어디에도 드라이브 파일 ID·주소·토큰을 싣지 않는다.
 *  - API-25~28 `POST /lectures/:date/{open,play,complete,download}` `{}` → 204. 첫 호출만 그 시각을 쓰고 반복은 쓰기 0. 강의 없으면 404.
 * GET은 생성을 시작하지 않는다.
 */
export function createLecturesRouter(deps: AppDeps): Router {
  const router = Router();
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };

  router.get(
    '/lectures/:date',
    wrap(async (req, res) => {
      const date = dateParam(req.params.date);
      const view = await loadLectureView(requestDb(res, deps.db), sessionOf(res).uid, date, deps.clock.now());
      res.status(200).set('Cache-Control', 'private, no-store').json(view satisfies LectureViewResponse);
    }),
  );

  router.get(
    '/lectures/:date/audio',
    wrap(async (req, res) => {
      const date = dateParam(req.params.date);
      const target = await loadPlayableLecture(requestDb(res, deps.db), sessionOf(res).uid, date, deps.clock.now());
      if (target === null) throw lectureNotFound();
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
          log({ stage: 'lecture_audio', status: 'error', extra: { error: error.code } }, logOptions);
          throw lectureAudioUnavailable();
        }
        throw error;
      }
      res.status(range === null ? 200 : 206).set({
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'private, no-store',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(wanted.end - wanted.start + 1),
        ...(range === null ? {} : { 'Content-Range': `bytes ${wanted.start}-${wanted.end}/${target.bytes}` }),
      });
      playback.body.on('error', () => {
        log({ stage: 'lecture_stream', status: 'error' }, logOptions);
        res.destroy();
      });
      playback.body.pipe(res);
    }),
  );

  router.post(
    '/lectures/:date/:event',
    wrap(async (req, res, next) => {
      const event = String(req.params.event);
      if (!isLectureEventKind(event)) {
        next();
        return;
      }
      const date = dateParam(req.params.date);
      if (!EmptyBody.safeParse(req.body ?? {}).success) throw validationFailed();
      const result = await recordLectureEvent({ db: requestDb(res, deps.db), clock: deps.clock }, sessionOf(res).uid, date, event);
      if (result === 'not_found') throw lectureNotFound();
      res.status(204).end();
    }),
  );

  router.post(
    '/lectures/:date/regenerate',
    wrap(async (req, res) => {
      const date = KstDateSchema.safeParse(String(req.params.date));
      const body = RegenerateBody.safeParse(req.body ?? {});
      if (!date.success || !body.success) throw validationFailed();
      const db = requestDb(res, deps.db);
      const runner = lectureRunnerDeps(deps, db);
      if (runner === null) throw new ApiHttpError(503, 'MAINTENANCE', '지금은 강의를 다시 만들 수 없어요.');
      const uid = sessionOf(res).uid;
      try {
        await startRegeneration(runner, uid, date.data, accountOf(res).kind);
      } catch (error) {
        if (error instanceof LectureRegenError) {
          if (error.code === 'CAP_LECTURE' || error.code === 'CAP_TTS') {
            // 개인 상한 429는 경보 없이 일일 요약 건수(`cap_429_count`)만 남긴다(S5-3).
            const account = accountOf(res);
            await noteCap429(db, deps.clock, { uid, accountKind: account.kind, date: kstDate(deps.clock.now()), code: error.code }, deps.sink);
          }
          throw mapRegenError(error);
        }
        throw error;
      }
      const budgetMs = runner.engine.regenSyncBudgetMs ?? LECTURE_RUN_BUDGET_MS;
      const result = await runLectureJob(runner, uid, date.data, { deadlineMs: deps.clock.now().getTime() + budgetMs });
      if (result.outcome === 'ready') {
        res.status(200).json({ status: 'ready' } satisfies LectureRegenerateResponse);
        return;
      }
      // 응답 상태는 200 ready·202 generating 둘뿐이다. 동기 실행이 failed로 끝나면 표준 오류 본문 503 INTERNAL.
      if (result.outcome === 'failed') throw new ApiHttpError(503, 'INTERNAL', '강의를 만들지 못했어요. 잠시 뒤에 다시 시도해 주세요.');
      res.status(202).json({ status: 'generating' } satisfies LectureRegenerateResponse);
    }),
  );

  return router;
}
