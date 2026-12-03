import type { KstDate } from '../../../shared/types/common.js';
import { usageDailyKey } from '../../lib/keys.js';

/** accounts/{uid}/calls/{call_id} (CallModule 소유, 복기 필드는 ReviewModule). */
export function callDocPath(uid: string, callId: string): string {
  return `accounts/${uid}/calls/${callId}`;
}

export function callsCollectionPath(uid: string): string {
  return `accounts/${uid}/calls`;
}

/** accounts/{uid}/calls/{call_id}/transcript/main (ReviewModule 소유 Transcript, E-10). */
export function transcriptDocPath(uid: string, callId: string): string {
  return `${callDocPath(uid, callId)}/transcript/main`;
}

/** accounts/{uid}/mistakes (ReviewModule 소유). 통화 모듈은 읽기만 한다. */
export function mistakesCollectionPath(uid: string): string {
  return `accounts/${uid}/mistakes`;
}

export function mistakeDocPath(uid: string, mistakeId: string): string {
  return `${mistakesCollectionPath(uid)}/${mistakeId}`;
}

/** usage_daily/{uid}_{date}. CallModule은 `call_sec_used`·`call_sec_refunded`·`call_starts`만 쓴다. */
export function usageDailyDocPath(uid: string, date: KstDate): string {
  return `usage_daily/${usageDailyKey(uid, date)}`;
}

/** system_state/main(유지보수 모드 읽기). */
export const SYSTEM_STATE_MAIN_PATH = 'system_state/main';
