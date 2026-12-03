import { Timestamp } from 'firebase-admin/firestore';
import { CALL_HEARTBEAT_INTERVAL_SEC, CALL_STUCK_LIVE_SEC, CALL_STUCK_SETUP_SEC } from '../../config/caps.js';
import { assertOwnedKeys, updateValidated, type Db } from '../../lib/firestore.js';
import { CallSessionSchema } from '../../lib/schema/index.js';
import { callDocPath } from './paths.js';

/**
 * 하트비트. 타이머를 쓰지 않는다. 받은 프레임·이벤트의 시각(주입된 `Clock`)으로만 판정하고,
 * 마지막 기록에서 60초가 지난 뒤 처음 처리하는 프레임에서 `last_heartbeat_at`을 쓴다.
 */
export const HEARTBEAT_INTERVAL_MS = CALL_HEARTBEAT_INTERVAL_SEC * 1000;
export const STUCK_LIVE_MS = CALL_STUCK_LIVE_SEC * 1000;
export const STUCK_SETUP_MS = CALL_STUCK_SETUP_SEC * 1000;

export class HeartbeatTracker {
  constructor(private lastWrittenMs: number) {}

  /** 이 시각의 프레임에서 하트비트를 써야 하는가(마지막 기록에서 60초 이상). */
  due(nowMs: number): boolean {
    return nowMs - this.lastWrittenMs >= HEARTBEAT_INTERVAL_MS;
  }

  /** 기록했다고 표시한다(쓰기가 실패해도 다음 프레임마다 다시 쓰지 않도록 시도 시각으로 옮긴다). */
  mark(nowMs: number): void {
    this.lastWrittenMs = nowMs;
  }
}

/** `live`인데 마지막 하트비트에서 2분을 넘겼는가(정확히 2분은 아직 아니다). */
export function isLiveStuck(lastHeartbeatMs: number, nowMs: number): boolean {
  return nowMs - lastHeartbeatMs > STUCK_LIVE_MS;
}

/** `created`·`connecting`에 60초를 넘게 머물렀는가(정확히 60초는 아직 아니다). */
export function isSetupStuck(startedMs: number, nowMs: number): boolean {
  return nowMs - startedMs > STUCK_SETUP_MS;
}

/** `last_heartbeat_at` 한 필드만 쓴다(쓰기 1건). */
export async function writeHeartbeat(db: Db, uid: string, callId: string, now: Date): Promise<void> {
  const patch = { last_heartbeat_at: Timestamp.fromDate(now) };
  assertOwnedKeys(patch, ['last_heartbeat_at']);
  await updateValidated(db, CallSessionSchema, callDocPath(uid, callId), patch);
}
