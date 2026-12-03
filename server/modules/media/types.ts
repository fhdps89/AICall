import type { Clock } from '../../adapters/clock.js';
import type { DriveStore } from '../../adapters/drive/types.js';
import type { Db } from '../../lib/firestore.js';
import type { LogOptions } from '../../logger.js';
import type { DriveAuthGuard } from './authGuard.js';
import type { RaiseAlert } from './errors.js';

/** MediaModule 함수들이 같이 쓰는 의존성. */
export interface MediaDeps {
  db: Db;
  drive: DriveStore;
  clock: Clock;
  guard: DriveAuthGuard;
  raiseAlert: RaiseAlert;
  sink?: LogOptions['sink'];
  /**
   * `ONCALL_V2_DRIVE_FOLDER_ID`(선택). `system_state/drive`에 루트가 없을 때만 루트 `원콜V2`의 시작값으로 한 번 쓴다.
   * 값이 있으면 이름으로 루트를 찾거나 새로 만들지 않는다.
   */
  driveRootFolderId?: string;
}
