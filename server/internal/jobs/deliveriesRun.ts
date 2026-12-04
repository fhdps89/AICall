import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import type { AccountKind, KstDate, OpsAlertCode } from '../../../shared/types/common.js';
import type { Clock } from '../../adapters/clock.js';
import {
  PUSH_TTL_SEC,
  PUSH_URGENCY,
  classifyPushStatus,
  lecturePushPayload,
  type PushOutcome,
  type PushSender,
} from '../../adapters/pushSender.js';
import { requestDb } from '../../api/context.js';
import type { AppDeps } from '../../api/deps.js';
import { ApiHttpError, validationFailed } from '../../api/errors.js';
import { DELIVERIES_FROM_KST, DELIVERIES_RUN_BUDGET_MS, DELIVERY_ALERT_FROM_KST, LATE_DELIVERY_UNTIL_KST } from '../../config/caps.js';
import type { Db } from '../../lib/firestore.js';
import { kstAt, kstDate } from '../../lib/kstDate.js';
import { log, type LogOptions } from '../../logger.js';
import { ACCOUNTS_COLLECTION } from '../../modules/account/paths.js';
import { listActiveSubscriptions, recordPushResult, type ActivePushSubscription } from '../../modules/account/pushSubs.js';
import { markLectureDelivered, markLectureNoSubscription } from '../../modules/lecture/delivery.js';
import { lectureDocPath, lectureJobDocPath } from '../../modules/lecture/paths.js';
import { raiseOpsAlert, type RaiseOpsAlertResult } from '../opsAlerts.js';

export interface DeliveriesRunResult {
  /** 시간 예산 안에 처리하지 못한 대상 수. 0보다 크면 폴러가 곧바로 다시 부른다. */
  remaining: number;
  /** 이번 호출에서 결론을 낸 대상 수(발송 성공·건너뜀·일시 실패). */
  processed: number;
  /** 발송 성공(구독 1개 이상 2xx) 수. */
  sent: number;
  /** 활성 구독이 없어 건너뛴 수(`delivery_skipped='no_subscription'`). */
  skipped: number;
}

export interface DeliveriesRunDeps {
  db: Db;
  clock: Clock;
  sender: PushSender;
  raiseAlert?: (code: OpsAlertCode, accountKind: AccountKind, detail: string) => Promise<RaiseOpsAlertResult>;
  sink?: LogOptions['sink'];
}

interface Candidate {
  uid: string;
  kind: AccountKind;
}

interface Miss {
  uid: string;
  reason: 'not_sent' | 'not_playable';
}

const MINUTE_MS = 60_000;

/** 발송 창: 그날 07:00 이상, 12:00 정각 분(12:00:59.999)까지. 12:01:00부터는 보내지 않는다. */
export function deliveryWindow(now: Date): { date: KstDate; open: boolean; alertDue: boolean } {
  const date = kstDate(now);
  const nowMs = now.getTime();
  const fromMs = kstAt(date, DELIVERIES_FROM_KST).getTime();
  const untilMs = kstAt(date, LATE_DELIVERY_UNTIL_KST).getTime() + MINUTE_MS;
  return { date, open: nowMs >= fromMs && nowMs < untilMs, alertDue: nowMs >= kstAt(date, DELIVERY_ALERT_FROM_KST).getTime() };
}

/** 경보 상세에는 uid 해시 앞 8자·건수·사유 코드만(PII 금지, §3.1). */
function uidHash8(uid: string): string {
  return createHash('sha256').update(uid).digest('hex').slice(0, 8);
}

function missDetail(misses: Miss[]): string {
  const notSent = misses.filter((miss) => miss.reason === 'not_sent').length;
  const notPlayable = misses.length - notSent;
  const ids = misses.map((miss) => uidHash8(miss.uid)).join(',');
  return `not_sent=${notSent} not_playable=${notPlayable} uids=${ids}`;
}

/** 한 강의를 활성 구독 전부에 보낸다. 2xx가 하나라도 있으면 성공. 404·410 구독은 `gone`, 나머지(5xx·429·네트워크)는 일시 실패. */
async function sendToSubscriptions(
  deps: DeliveriesRunDeps,
  uid: string,
  date: KstDate,
  subs: ActivePushSubscription[],
  logOptions: LogOptions,
): Promise<{ ok: number; gone: number; transient: number }> {
  const counts = { ok: 0, gone: 0, transient: 0 };
  const payload = lecturePushPayload(date);
  for (const sub of subs) {
    let outcome: PushOutcome;
    try {
      const { status } = await deps.sender.send(sub, payload, { ttlSec: PUSH_TTL_SEC, urgency: PUSH_URGENCY });
      outcome = classifyPushStatus(status);
    } catch {
      outcome = 'transient';
    }
    counts[outcome] += 1;
    if (outcome !== 'transient') {
      try {
        await recordPushResult(deps.db, deps.clock, uid, sub, outcome);
      } catch {
        log({ stage: 'deliveries_sub_record', status: 'error', extra: { outcome } }, logOptions);
      }
    }
  }
  return counts;
}

/**
 * API-44 본체(S5-1). 그날(KST) 07:00~12:00 점검마다:
 *  ① 대상 = `playable=true`, `delivered_at` 없음인 그날 DailyLecture(사용 중지 계정 제외).
 *  ② 활성 구독이 없으면 `delivery_skipped='no_subscription'`(07:15 알림 제외).
 *  ③ 활성 구독 전부에 TTL 6시간·urgency high·`{date, url:'/lecture/YYYY-MM-DD'}`로 보내고, 2xx가 하나라도 있으면 `delivered_at`·`delivered_channel='web_push'`.
 *     404·410 구독은 `gone`. 전부 5xx·네트워크 실패면 기록 없이 다음 10분 점검에서 다시 보낸다(12:00 점검까지).
 *  ④ 07:15 이후에는 대상 가운데 이번 실행 뒤에도 미발송인 강의와, 잡은 있는데 재생할 수 없는 강의를 모아 `DELIVERY_MISSED`(날짜·종류당 1건).
 * 창 밖(07:00 전, 12:01 이후)에는 아무것도 보내지 않고 0을 돌려준다. 일시 실패는 `remaining`에 넣지 않는다(같은 틱 즉시 재호출 대신 다음 틱).
 */
export async function runDeliveries(deps: DeliveriesRunDeps, budgetMs: number = DELIVERIES_RUN_BUDGET_MS): Promise<DeliveriesRunResult> {
  const start = deps.clock.now();
  const startMs = start.getTime();
  const deadlineMs = startMs + budgetMs;
  const logOptions: LogOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  const window = deliveryWindow(start);
  const result: DeliveriesRunResult = { remaining: 0, processed: 0, sent: 0, skipped: 0 };
  if (!window.open) {
    log({ stage: 'deliveries_run', status: 'ok', extra: { date: window.date, outside_window: true } }, logOptions);
    return result;
  }
  const { date } = window;

  const candidates: Candidate[] = [];
  const misses: Record<AccountKind, Miss[]> = { real: [], test: [] };
  for (const account of await deps.db.list(ACCOUNTS_COLLECTION)) {
    if (account.data.status === 'disabled') continue;
    const kind: AccountKind = account.data.kind === 'test' ? 'test' : 'real';
    const lecture = await deps.db.get(lectureDocPath(account.id, date));
    if (lecture !== null && lecture.delivered_at instanceof Timestamp) continue;
    if (lecture !== null && lecture.playable === true) {
      candidates.push({ uid: account.id, kind });
      continue;
    }
    // 재생 불가: 그날 강의 잡이 있는데 재생할 강의가 없다(생성 중·실패·프리플라이트 실패). 07:15 이후에만 센다.
    if (window.alertDue && (await deps.db.get(lectureJobDocPath(account.id, date))) !== null) {
      misses[kind].push({ uid: account.id, reason: 'not_playable' });
    }
  }

  let gone = 0;
  let transientFailures = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    if (deps.clock.now().getTime() >= deadlineMs) {
      result.remaining = candidates.length - index;
      break;
    }
    const target = candidates[index] as Candidate;
    try {
      const subs = await listActiveSubscriptions(deps.db, target.uid);
      if (subs.length === 0) {
        await markLectureNoSubscription(deps.db, target.uid, date);
        result.skipped += 1;
        result.processed += 1;
        continue;
      }
      const counts = await sendToSubscriptions(deps, target.uid, date, subs, logOptions);
      gone += counts.gone;
      if (counts.ok > 0) {
        await markLectureDelivered(deps.db, deps.clock, target.uid, date);
        result.sent += 1;
      } else {
        transientFailures += counts.transient > 0 ? 1 : 0;
        if (window.alertDue) misses[target.kind].push({ uid: target.uid, reason: 'not_sent' });
      }
      result.processed += 1;
    } catch (error) {
      log(
        { stage: 'deliveries_run_target', status: 'error', extra: { error_name: error instanceof Error ? error.name : 'unknown' } },
        logOptions,
      );
      if (window.alertDue) misses[target.kind].push({ uid: target.uid, reason: 'not_sent' });
      result.processed += 1;
    }
  }

  if (window.alertDue && deps.raiseAlert) {
    for (const kind of ['real', 'test'] as const) {
      if (misses[kind].length === 0) continue;
      try {
        await deps.raiseAlert('DELIVERY_MISSED', kind, missDetail(misses[kind]));
      } catch {
        log({ stage: 'deliveries_alert', status: 'error', extra: { kind } }, logOptions);
      }
    }
  }

  log(
    {
      stage: 'deliveries_run',
      status: 'ok',
      latency_ms: deps.clock.now().getTime() - startMs,
      extra: {
        date,
        ...result,
        gone_subscriptions: gone,
        transient_failures: transientFailures,
        missed_real: misses.real.length,
        missed_test: misses.test.length,
      },
    },
    logOptions,
  );
  return result;
}

const EmptyBodySchema = z.object({}).strict();

/**
 * API-44 `POST /internal/jobs/deliveries/run` `{}` → `{remaining, processed, sent, skipped}`. 비밀이 틀리면 라우터가 이미 404로 끊는다.
 * 푸시 어댑터(VAPID)가 없으면 503 `MAINTENANCE`(새 서버 기동은 VAPID 3개가 없으면 이미 거부한다).
 */
export function deliveriesRunHandler(deps: AppDeps): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    if (!EmptyBodySchema.safeParse(req.body ?? {}).success) {
      throw validationFailed();
    }
    if (!deps.push) {
      throw new ApiHttpError(503, 'MAINTENANCE', '웹 푸시가 설정되지 않았습니다.');
    }
    const db = requestDb(res, deps.db);
    const result = await runDeliveries(
      {
        db,
        clock: deps.clock,
        sender: deps.push.sender,
        raiseAlert: (code, accountKind, detail) => raiseOpsAlert(db, deps.clock, code, accountKind, detail),
        ...(deps.sink ? { sink: deps.sink } : {}),
      },
      deps.deliveriesRunBudgetMs ?? DELIVERIES_RUN_BUDGET_MS,
    );
    res.status(200).json(result);
  };
}
