import { EndProcessor } from '../modules/call/endCall.js';
import type { AppDeps } from './deps.js';

const processors = new WeakMap<AppDeps, EndProcessor>();

/**
 * 종료 처리기(S3-1). 같은 `deps`에는 하나만 만든다: 통화 서비스(끊긴 통화 즉시 녹음)·API-12·`reviews/run`·`media/run`이 같은 인스턴스를 써서
 * 같은 통화의 이중 처리를 한 곳에서 막는다. `audio`·`stt`가 없으면 undefined(종료 처리 기능 꺼짐).
 */
export function endProcessorFor(deps: AppDeps): EndProcessor | undefined {
  if (!deps.audio || !deps.stt) {
    return undefined;
  }
  let processor = processors.get(deps);
  if (!processor) {
    processor = new EndProcessor({
      db: deps.db,
      clock: deps.clock,
      audio: deps.audio,
      stt: deps.stt,
      drive: deps.drive,
      guard: deps.driveGuard,
      ...(deps.driveRootFolderId ? { driveRootFolderId: deps.driveRootFolderId } : {}),
      ...(deps.endTuning?.encode ? { encode: deps.endTuning.encode } : {}),
      ...(deps.endTuning?.graceWait ? { graceWait: deps.endTuning.graceWait } : {}),
      ...(deps.endTuning?.syncBudgetMs !== undefined ? { syncBudgetMs: deps.endTuning.syncBudgetMs } : {}),
      ...(deps.sink ? { sink: deps.sink } : {}),
      ...(deps.reviewLlm ? { reviewLlm: deps.reviewLlm } : {}),
    });
    processors.set(deps, processor);
  }
  return processor;
}
