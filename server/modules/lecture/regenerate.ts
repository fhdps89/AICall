import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { LectureJob } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import {
  DAILY_LECTURE_SUCCESS_LIMIT,
  DAILY_TTS_FAILED_SEC_LIMIT,
  DAILY_TTS_SUCCESS_SEC_LIMIT,
  LECTURE_MAX_SEC,
} from '../../config/caps.js';
import { assertTransition } from '../../domain/stateMachines.js';
import { txUpdateValidated, type Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { LectureJobSchema } from '../../lib/schema/index.js';
import { txReadUsage } from '../call/dailyLimit.js';
import { txReadJob } from './lease.js';
import { lectureJobDocPath } from './paths.js';

/**
 * 수동 재생성(API-24, 설계서 §4.3·§8).
 *  - 당일(`kstDate(now)`)만. 다른 날짜는 `NOT_TODAY`.
 *  - `ready → generating`(trigger=manual_regen, attempt_no=2): 재료는 그날 `mistake_ids`로 고정, 대본부터 새로 만든다.
 *  - `failed → generating`(수동 재시도): 저장된 대본·퀴즈를 두고 실패한 단계부터 다시, 시도 수는 0부터.
 *  - 생성 중에도 기존 본(DailyLecture)은 그대로 재생된다. 새 본이 업로드·검증·커밋된 뒤에만 옛 mp3를 지운다(runner).
 *  - 상한: `lecture_success`(real 2·test 5) 이상이면 `CAP_LECTURE`, 성공 합성 초에 한 편(최대 370초)을 더하면
 *    상한(real 1200·test 3000)을 넘거나 실패 합성 초가 600초 이상이면 `CAP_TTS`(추가 합성 차단).
 *  - 실수 상태는 바꾸지 않는다.
 */

export type RegenErrorCode = 'NOT_TODAY' | 'NOT_FOUND' | 'NOT_READY' | 'CAP_LECTURE' | 'CAP_TTS';

export class LectureRegenError extends Error {
  constructor(readonly code: RegenErrorCode) {
    super(`lecture regeneration rejected: ${code}`);
    this.name = 'LectureRegenError';
  }
}

export async function startRegeneration(
  deps: { db: Db; clock: Clock },
  uid: string,
  date: KstDate,
  accountKind: AccountKind,
): Promise<LectureJob> {
  const path = lectureJobDocPath(uid, date);
  return deps.db.runTransaction(async (tx) => {
    const now = deps.clock.now();
    if (date !== kstDate(now)) throw new LectureRegenError('NOT_TODAY');
    const job = await txReadJob(tx, uid, date);
    const usage = await txReadUsage(tx, uid, date);
    if (job === null) throw new LectureRegenError('NOT_FOUND');
    if (job.status !== 'ready' && job.status !== 'failed') throw new LectureRegenError('NOT_READY');
    const lectures = usage?.lecture_success ?? 0;
    const success = usage?.tts_sec_success ?? 0;
    const failed = usage?.tts_sec_failed ?? 0;
    if (lectures >= DAILY_LECTURE_SUCCESS_LIMIT[accountKind]) throw new LectureRegenError('CAP_LECTURE');
    if (success + LECTURE_MAX_SEC > DAILY_TTS_SUCCESS_SEC_LIMIT[accountKind] || failed >= DAILY_TTS_FAILED_SEC_LIMIT[accountKind]) {
      throw new LectureRegenError('CAP_TTS');
    }
    const common = {
      status: 'generating' as const,
      trigger: 'manual_regen' as const,
      attempt_no: 2 as const,
      lease_until: null,
      stage_attempts: 0,
      upload_attempts: 0,
      next_retry_at: null,
      last_error: null,
      updated_at: Timestamp.fromDate(now),
    };
    let patch;
    if (job.status === 'ready') {
      assertTransition('SM-3', 'ready', 'generating', { trigger: 'manual_regen', same_day: true, attempt_no: 2 });
      patch = { ...common, stage: 'script' as const, script_text: null, quiz_items: [] };
    } else {
      assertTransition('SM-3', 'failed', 'generating', { trigger: 'manual_regen' });
      patch = { ...common, stage: job.stage === 'done' ? ('script' as const) : job.stage };
    }
    txUpdateValidated(tx, LectureJobSchema, path, patch);
    return { ...job, ...patch } as LectureJob;
  });
}
