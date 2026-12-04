import type { Request, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import type { AccountKind, KstDate } from '../../shared/types/common.js';
import type { InternalStatus } from '../../shared/types/api.js';
import { requestDb } from '../api/context.js';
import type { AppDeps } from '../api/deps.js';
import { validationFailed } from '../api/errors.js';
import type { Db } from '../lib/firestore.js';
import { kstDate } from '../lib/kstDate.js';
import { AccountKindSchema, KstDateSchema } from '../lib/schema/index.js';
import { isLiveStuck, isSetupStuck } from '../modules/call/heartbeat.js';
import { callsCollectionPath } from '../modules/call/paths.js';
import { LECTURE_JOBS_COLLECTION } from '../modules/lecture/paths.js';
import { SYSTEM_STATE_MAIN } from '../modules/lecture/systemState.js';
import { listAccounts } from '../modules/media/expire.js';
import { lectureDocPath } from '../modules/media/paths.js';
import { preflightResultsFor } from '../modules/media/preflight.js';

const StatusQuerySchema = z
  .object({
    date: KstDateSchema.optional(),
    /** 선택: 그 종류 계정만 센다(감시가 test 경보에 「[TEST]」를 붙이려고 real·test를 따로 묻는다). 없으면 전체. */
    kind: AccountKindSchema.optional(),
  })
  .strict();

const millisOf = (value: unknown): number | null => (value instanceof Timestamp ? value.toMillis() : null);

/**
 * API-45 `GET /internal/status?date=&kind=` → `InternalStatus`. 읽기만 한다(쓰기 0건: GET이라 계측 Db가 쓰기를 막는다).
 * - `lectures`: 그날 `lecture_jobs`의 상태별 수(`targets`=잡 수)와 그날 DailyLecture 중 `playable=true` 수.
 * - `preflight`: 그날 프리플라이트 감사의 파일별 마지막 결과(ok·fail).
 * - `deliveries`: 그날 DailyLecture의 발송 기록(S5-1 전에는 모두 미발송). `not_playable`은 잡은 있는데 재생 가능한 강의가 없는 수.
 * - `reviews`: 복기 대기(`ended`·`ended_interrupted`)와 고착 통화(live 2분·준비 60초 초과) 수(날짜와 무관한 지금 값).
 */
export async function readInternalStatus(db: Db, now: Date, date: KstDate, kind?: AccountKind): Promise<InternalStatus> {
  const system = await db.get(SYSTEM_STATE_MAIN);
  const lastRunMs = millisOf(system?.last_internal_run_at);
  const accounts = (await listAccounts(db)).filter((account) => kind === undefined || account.accountKind === kind);
  const uids = new Set(accounts.map((account) => account.uid));

  const lectures = { targets: 0, pending: 0, generating: 0, ready: 0, failed: 0, playable: 0 };
  const jobUids = new Set<string>();
  for (const row of await db.list(LECTURE_JOBS_COLLECTION, { field: 'date', op: '==', value: date })) {
    const uid = String(row.data.uid);
    if (!uids.has(uid)) continue;
    jobUids.add(uid);
    lectures.targets += 1;
    const status = row.data.status;
    if (status === 'pending' || status === 'generating' || status === 'ready' || status === 'failed') lectures[status] += 1;
  }

  const preflightByFile = await preflightResultsFor(db, date);
  const preflight = { ok: 0, fail: 0 };
  const deliveries = { delivered: 0, skipped_no_subscription: 0, not_delivered: 0, not_playable: 0 };
  const reviews = { unreviewed: 0, stuck_live: 0 };
  const nowMs = now.getTime();

  for (const account of accounts) {
    const lecture = await db.get(lectureDocPath(account.uid, date));
    const playable = lecture?.playable === true;
    if (lecture !== null) {
      if (playable) lectures.playable += 1;
      const fileId = lecture.drive_file_id;
      const result = typeof fileId === 'string' ? preflightByFile.get(fileId) : undefined;
      if (result === 'ok') preflight.ok += 1;
      if (result === 'fail') preflight.fail += 1;
      if (lecture.delivered_at instanceof Timestamp) deliveries.delivered += 1;
      else if (lecture.delivery_skipped === 'no_subscription') deliveries.skipped_no_subscription += 1;
      else if (playable) deliveries.not_delivered += 1;
    }
    if (jobUids.has(account.uid) && !playable) deliveries.not_playable += 1;

    const calls = callsCollectionPath(account.uid);
    reviews.unreviewed += (await db.countWhere(calls, 'status', 'ended')) + (await db.countWhere(calls, 'status', 'ended_interrupted'));
    for (const status of ['live', 'created', 'connecting'] as const) {
      for (const row of await db.list(calls, { field: 'status', op: '==', value: status })) {
        const startedMs = millisOf(row.data.started_at);
        if (startedMs === null) continue;
        const stuck =
          status === 'live' ? isLiveStuck(millisOf(row.data.last_heartbeat_at) ?? startedMs, nowMs) : isSetupStuck(startedMs, nowMs);
        if (stuck) reviews.stuck_live += 1;
      }
    }
  }

  return {
    date,
    maintenance: system?.maintenance === true,
    last_internal_run_at: lastRunMs === null ? null : new Date(lastRunMs).toISOString(),
    lectures,
    preflight,
    deliveries,
    reviews,
  };
}

/** API-45 핸들러. 잘못된 질의는 400, 날짜가 없으면 오늘(KST). */
export function statusHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const parsed = StatusQuerySchema.safeParse(req.query);
    if (!parsed.success) throw validationFailed();
    const now = deps.clock.now();
    const status = await readInternalStatus(requestDb(res, deps.db), now, parsed.data.date ?? kstDate(now), parsed.data.kind);
    res.status(200).json(status);
  };
}
