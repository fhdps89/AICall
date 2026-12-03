import { DriveStoreError } from '../../adapters/drive/types.js';
import { log } from '../../logger.js';
import { errorCode, isAuthFailure } from './errors.js';
import type { MediaDeps } from './types.js';

/** 사용량이 한도의 90% 이상이면 `QUOTA_90`. */
export const QUOTA_ALERT_NUMERATOR = 9;
export const QUOTA_ALERT_DENOMINATOR = 10;

export type QuotaCheck =
  | {
      status: 'ok';
      usage: number;
      /** `about.get`에 한도가 없으면(무제한 계정) null. */
      limit: number | null;
      ratio: number | null;
      /** 이번 호출이 `QUOTA_90` 문서를 새로 만들었는가(같은 날 두 번째부터는 false). */
      alerted: boolean;
    }
  | { status: 'auth_failed' }
  | { status: 'unavailable' };

/**
 * 04:00 `media/run`과 06:30 프리플라이트가 부르는 쿼터 확인(`about.get`). 한도가 있고 사용량이 90% 이상이면 `QUOTA_90`을 올린다.
 * 경보는 `raiseOpsAlert`가 날짜당 1건으로 막으므로 같은 날 여러 번 불러도 문서는 1건이다. 한도가 없거나 0이면 경보 없음.
 * 성공하면 인증 차단(`DriveAuthGuard`)을 풀고, 갱신 토큰 실패면 차단을 켜고 `DRIVE_AUTH_FAILED`를 올린다.
 */
export async function checkQuota(deps: MediaDeps): Promise<QuotaCheck> {
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  let quota: { usage: number; limit: number | null };
  try {
    quota = await deps.drive.getQuota();
  } catch (error) {
    if (isAuthFailure(error)) {
      deps.guard.markFailed();
      await deps.raiseAlert('DRIVE_AUTH_FAILED', 'real', 'drive credentials rejected during quota check');
      log({ stage: 'media_quota', status: 'error', extra: { error: errorCode(error) } }, logOptions);
      return { status: 'auth_failed' };
    }
    log({ stage: 'media_quota', status: 'error', extra: { error: error instanceof DriveStoreError ? errorCode(error) : 'unknown_error' } }, logOptions);
    return { status: 'unavailable' };
  }
  deps.guard.clear();
  const { usage, limit } = quota;
  const hasLimit = limit !== null && limit > 0;
  const ratio = hasLimit ? usage / limit : null;
  let alerted = false;
  if (hasLimit && usage * QUOTA_ALERT_DENOMINATOR >= limit * QUOTA_ALERT_NUMERATOR) {
    const alert = await deps.raiseAlert('QUOTA_90', 'real', `usage_pct=${Math.floor((usage / limit) * 100)}`);
    alerted = alert.created;
  }
  log({ stage: 'media_quota', status: 'ok', extra: { ratio, limited: hasLimit, alerted } }, logOptions);
  return { status: 'ok', usage, limit, ratio, alerted };
}
