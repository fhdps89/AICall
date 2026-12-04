import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AccountKind, KstDate } from '../../shared/types/common.js';
import type { CallStatus } from '../../shared/types/entities.js';
import type { InternalSummary } from '../../shared/types/api.js';
import { requestDb } from '../api/context.js';
import type { AppDeps } from '../api/deps.js';
import { validationFailed } from '../api/errors.js';
import type { Db } from '../lib/firestore.js';
import { kstDate } from '../lib/kstDate.js';
import { AccountKindSchema, KstDateSchema } from '../lib/schema/index.js';
import { dailyCostOf, loadDailyCostSources } from '../modules/cost/costAlert.js';
import { lectureDocPath } from '../modules/media/paths.js';

const SummaryQuerySchema = z
  .object({
    date: KstDateSchema.optional(),
    /** 선택: 기본 real. 감시가 test를 따로 볼 때만 `kind=test`. */
    kind: AccountKindSchema.optional(),
  })
  .strict();

/** 연결까지 간 통화(시작 전 실패·준비 중은 세지 않는다). */
const CONNECTED_STATUSES: ReadonlySet<CallStatus> = new Set<CallStatus>(['live', 'ended', 'ended_interrupted', 'reviewed']);

/**
 * API-51 일일 요약(S5-3). 읽기만 한다(GET이라 계측 Db가 쓰기를 막는다, 쓰기 0).
 * 전송 시각·경로는 §3.6 #15 확인 대기라 이 단계는 조회 API만 둔다.
 * 개인 상한 429는 `ops_alerts`를 만들지 않고 여기 건수로만 보인다.
 */
export async function readDailySummary(db: Db, date: KstDate, kind: AccountKind = 'real'): Promise<InternalSummary> {
  const sources = await loadDailyCostSources(db, date, kind);
  const calls = sources.calls.filter((call) => CONNECTED_STATUSES.has(call.status));
  let noSubscription = 0;
  for (const account of sources.accounts) {
    const lecture = await db.get(lectureDocPath(account.uid, date));
    if (lecture?.delivery_skipped === 'no_subscription') noSubscription += 1;
  }
  return {
    date,
    kind,
    calls: calls.length,
    cap_429_count: sources.usage.reduce((sum, row) => sum + row.cap_429_count, 0),
    no_subscription_count: noSubscription,
    retrieval_missed_count: sources.calls.filter((call) => call.retrieval_missed).length,
    cost_usd: dailyCostOf(sources).total_usd,
  };
}

/** API-51 핸들러. 잘못된 질의는 400, 날짜가 없으면 오늘(KST). 비밀이 틀리면 라우터가 이미 404로 끊는다. */
export function summaryHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const parsed = SummaryQuerySchema.safeParse(req.query);
    if (!parsed.success) throw validationFailed();
    const date = parsed.data.date ?? kstDate(deps.clock.now());
    res.status(200).json(await readDailySummary(requestDb(res, deps.db), date, parsed.data.kind ?? 'real'));
  };
}
