import { MediaError } from './errors.js';

/**
 * 드라이브 인증 실패 상태(기동 중). 갱신 토큰이 거부되면 켜지고, 켜져 있는 동안 업로드와 재생 프록시는
 * `DRIVE_AUTH_FAILED`로 막힌다. `media/run`의 쿼터 확인(`about.get`)이 성공하면 풀린다.
 * 프로세스 안의 메모리 상태일 뿐이라 Firestore 쓰기가 아니다(GET 프록시도 켤 수 있다).
 */
export class DriveAuthGuard {
  private failed = false;

  get blocked(): boolean {
    return this.failed;
  }

  markFailed(): void {
    this.failed = true;
  }

  clear(): void {
    this.failed = false;
  }

  /** 막힌 상태면 `MediaError('DRIVE_AUTH_FAILED')`. */
  assertUsable(): void {
    if (this.failed) {
      throw new MediaError('DRIVE_AUTH_FAILED', 'drive credentials were rejected');
    }
  }
}
