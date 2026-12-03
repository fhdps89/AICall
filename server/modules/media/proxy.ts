import { log } from '../../logger.js';
import { errorCode, isAuthFailure, MediaError } from './errors.js';
import type { MediaDeps } from './types.js';

export type PlaybackDeps = Pick<MediaDeps, 'drive' | 'clock' | 'guard' | 'sink'>;

/**
 * 재생 프록시가 드라이브에서 Range를 읽는 통로(API-15·API-23이 쓴다). 브라우저에 드라이브 주소·토큰을 주지 않고 서버가 바이트만 넘긴다.
 * GET은 쓰기 0건이라 MediaAudit도 `ops_alerts`도 쓰지 않는다(재생 Range 요청마다 감사 금지, 프록시 장애는 로그 + 503만, 경보는 `media/run`).
 * - 인증이 막힌 상태이거나 갱신 토큰이 거부되면 `MediaError('DRIVE_AUTH_FAILED')`(차단도 켠다).
 * - 그 밖의 드라이브 오류나 206이 아닌 응답은 `MediaError('DRIVE_UNAVAILABLE')`(호출 쪽이 503으로 답한다).
 */
export async function readPlaybackRange(
  deps: PlaybackDeps,
  fileId: string,
  range: { start: number; end: number },
): Promise<{ body: NodeJS.ReadableStream; headers: Record<string, string> }> {
  deps.guard.assertUsable();
  const logOptions = { clock: deps.clock, ...(deps.sink ? { sink: deps.sink } : {}) };
  try {
    const response = await deps.drive.readRange(fileId, range);
    if (response.status !== 206) {
      const destroyable = response.body as { destroy?: () => void };
      destroyable.destroy?.();
      throw new MediaError('DRIVE_UNAVAILABLE', 'drive did not answer 206');
    }
    return { body: response.body, headers: response.headers };
  } catch (error) {
    if (error instanceof MediaError) {
      log({ stage: 'media_proxy', status: 'error', extra: { error: 'range_not_206' } }, logOptions);
      throw error;
    }
    log({ stage: 'media_proxy', status: 'error', extra: { error: errorCode(error) } }, logOptions);
    if (isAuthFailure(error)) {
      deps.guard.markFailed();
      throw new MediaError('DRIVE_AUTH_FAILED', 'drive credentials were rejected');
    }
    throw new MediaError('DRIVE_UNAVAILABLE', 'drive read failed');
  }
}
