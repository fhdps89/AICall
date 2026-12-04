import type { Request, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import type { AccountKind, KstDate, OpsAlertCode } from '../../shared/types/common.js';
import { requestDb } from '../api/context.js';
import type { AppDeps } from '../api/deps.js';
import { validationFailed } from '../api/errors.js';
import type { Db } from '../lib/firestore.js';
import { kstAt, kstDate } from '../lib/kstDate.js';
import { isKstDateString } from '../lib/schema/index.js';

/** 한 번에 돌려주는 경보 상한. 날짜·코드당 1건이라 하루 최대 28건(14코드 × real·test)이다. */
export const ALERTS_PAGE_MAX = 200;
export const OPS_ALERTS_COLLECTION = 'ops_alerts';

/** API-46 응답의 경보 한 건. `created_at`은 ISO 8601, `key`는 문서 ID(`{date}_{code}` / `{date}_TEST_{code}`, 감시의 중복 전송 방지 키). */
export interface OpsAlertView {
  key: string;
  date: KstDate;
  code: OpsAlertCode;
  account_kind: AccountKind;
  detail: string;
  created_at: string;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

const AlertsQuerySchema = z.object({ since: z.string().max(40).optional() }).strict();

/** `since`: ISO 시각이나 KST 날짜(그날 00:00 KST). 없으면 오늘 00:00 KST. 해석할 수 없으면 null. */
export function parseSince(since: string | undefined, now: Date): Date | null {
  if (since === undefined) return kstAt(kstDate(now), '00:00');
  if (isKstDateString(since)) return kstAt(since, '00:00');
  if (!ISO_INSTANT.test(since)) return null;
  const parsed = new Date(since);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/** `created_at >= since`인 경보를 만든 순서로. 쓰기 없음(서버는 「보냈음」을 기록하지 않고, 감시가 로컬 상태 파일로 1회만 보낸다). */
export async function listOpsAlerts(db: Pick<Db, 'list'>, since: Date): Promise<OpsAlertView[]> {
  const rows = await db.list(OPS_ALERTS_COLLECTION, { field: 'created_at', op: '>=', value: Timestamp.fromDate(since) });
  return rows
    .map((row) => {
      const createdAt = row.data.created_at instanceof Timestamp ? row.data.created_at.toDate() : new Date(0);
      return {
        key: row.id,
        date: String(row.data.date),
        code: row.data.code as OpsAlertCode,
        account_kind: row.data.account_kind === 'test' ? 'test' : 'real',
        detail: String(row.data.detail ?? ''),
        created_at: createdAt.toISOString(),
      } satisfies OpsAlertView;
    })
    .sort((a, b) => (a.created_at === b.created_at ? a.key.localeCompare(b.key) : a.created_at.localeCompare(b.created_at)))
    .slice(0, ALERTS_PAGE_MAX);
}

/** API-46 `GET /internal/alerts?since=` → `{alerts}`. */
export function alertsHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    const parsed = AlertsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw validationFailed();
    const since = parseSince(parsed.data.since, deps.clock.now());
    if (since === null) throw validationFailed();
    res.status(200).json({ alerts: await listOpsAlerts(requestDb(res, deps.db), since) });
  };
}
