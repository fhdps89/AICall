import type { Clock } from '../clock.js';
import { requestWait } from '../../lib/requestTimeout.js';
import type { EnvMap } from '../../config/env.js';
import { GoogleDriveStore } from './googleDriveStore.js';
import { isDriveErrorStatus, type DriveStore } from './types.js';

/**
 * 운영용 Drive 어댑터. 비밀 3개(`ONCALL_V2_DRIVE_CLIENT_ID`·`ONCALL_V2_DRIVE_CLIENT_SECRET`·`ONCALL_V2_DRIVE_REFRESH_TOKEN`)는
 * 값이 없으면 빈 문자열로 두어 첫 호출에서 인증 실패가 되게 한다. 있는지는 새 서버 기동(`server/index.ts`)이 먼저 검사한다.
 * 속도 제한 백오프 대기는 공용 유틸(`requestWait`, 3초 마감)만 거친다. 만들 때는 네트워크를 쓰지 않는다.
 */
export function createGoogleDriveStore(env: EnvMap, clock: Clock): DriveStore {
  return new GoogleDriveStore({
    clientId: env.ONCALL_V2_DRIVE_CLIENT_ID ?? '',
    clientSecret: env.ONCALL_V2_DRIVE_CLIENT_SECRET ?? '',
    refreshToken: env.ONCALL_V2_DRIVE_REFRESH_TOKEN ?? '',
    fetch: globalThis.fetch,
    clock,
    sleep: async (ms) => {
      await requestWait(ms);
    },
  });
}

export type DriveProbeResult = 'ok' | 'auth_failed' | 'unavailable';

/**
 * 기동 때 갱신 토큰으로 액세스 토큰을 받아 보는 확인(`about.get` 한 번). 인증 거부(자격 증명 없음·갱신 실패)면 'auth_failed'로,
 * 새 서버는 기동을 거부한다. 일시 장애(429·5xx·네트워크)는 'unavailable'이며 기동을 막지 않는다(그때그때 `media/run`이 경보).
 */
export async function probeDriveAuth(drive: DriveStore): Promise<DriveProbeResult> {
  try {
    await drive.getQuota();
    return 'ok';
  } catch (error) {
    return isDriveErrorStatus(error, 401) ? 'auth_failed' : 'unavailable';
  }
}
