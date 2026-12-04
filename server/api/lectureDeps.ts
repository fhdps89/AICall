import type { Db } from '../lib/firestore.js';
import { LectureAudioStore } from '../modules/lecture/audioStore.js';
import type { LectureRunnerDeps } from '../modules/lecture/runner.js';
import { createMediaDeps } from '../internal/jobs/mediaRun.js';
import type { AppDeps, LectureEngineDeps } from './deps.js';

/** 요청 하나의 Db(계측)로 강의 실행기 의존성을 묶는다. 강의 엔진이 없으면 null. */
export function lectureRunnerDeps(deps: AppDeps, db: Db): (LectureRunnerDeps & { engine: LectureEngineDeps }) | null {
  const engine = deps.lecture;
  if (!engine) return null;
  return {
    engine,
    db,
    clock: deps.clock,
    llm: engine.llm,
    tts: engine.tts,
    media: createMediaDeps(deps, db),
    audioStore: new LectureAudioStore(engine.audioDir),
    ...(engine.encode ? { encode: engine.encode } : {}),
    ...(engine.maxAudioBytes !== undefined ? { maxAudioBytes: engine.maxAudioBytes } : {}),
    ...(deps.sink ? { sink: deps.sink } : {}),
  };
}
