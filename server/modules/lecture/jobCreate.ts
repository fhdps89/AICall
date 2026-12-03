import { Timestamp } from 'firebase-admin/firestore';
import type { KstDate } from '../../../shared/types/common.js';
import type { LectureJob, Mistake } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { LECTURE_JOB_CREATE_KST } from '../../config/caps.js';
import { assertTransition } from '../../domain/stateMachines.js';
import { txCreateValidated, type Db } from '../../lib/firestore.js';
import { lectureJobKey } from '../../lib/keys.js';
import { kstAt, kstDate } from '../../lib/kstDate.js';
import { LectureJobSchema, MistakeSchema } from '../../lib/schema/index.js';
import { ACCOUNTS_COLLECTION } from '../account/paths.js';
import { lectureJobDocPath, mistakesCollectionPath } from './paths.js';
import { selectMaterials } from './select.js';

/**
 * 잡 생성(설계서 §4.3). 04:00(KST) 이후 실행만 잡을 만든다. `date`는 실행 시점의 `kstDate(now)`(발송일)다.
 * 재료는 그날 04:00 스냅샷 기준(`select.ts`)이라, 04:00 뒤에 복기된 실수는 같은 날 늦은 실행이 잡을 만들어도 들어가지 않고 다음 날로 넘어간다.
 * 대상이 0건이면 잡을 만들지 않는다. 같은 날 두 번 불러도 `lecture_jobs/{uid}_{date}` 하나뿐이다(멱등).
 * 복기는 잡을 만들지 않는다(이 함수는 `lectures/run`만 부른다).
 */

export interface JobCreateDeps {
  db: Db;
  clock: Clock;
}

export interface JobCreateResult {
  date: KstDate;
  /** 04:00 전 실행이면 false(아무것도 하지 않음). */
  window_open: boolean;
  created: number;
  existing: number;
  no_material: number;
}

/** 그날 잡 생성 기준 시각(KST 04:00). */
export function jobCreateCutoff(date: KstDate): Date {
  return kstAt(date, LECTURE_JOB_CREATE_KST);
}

export function newLectureJob(uid: string, date: KstDate, mistakeIds: string[], now: Date): LectureJob {
  return {
    job_id: lectureJobKey(uid, date),
    uid,
    date,
    mistake_ids: mistakeIds,
    status: 'pending',
    trigger: 'auto',
    attempt_no: 1,
    stage: 'script',
    lease_until: null,
    lease_epoch: 0,
    script_text: null,
    quiz_items: [],
    stage_attempts: 0,
    upload_attempts: 0,
    next_retry_at: null,
    last_error: null,
    cost_usd: 0,
    updated_at: Timestamp.fromDate(now),
  };
}

async function listDueLecture(db: Db, uid: string): Promise<Mistake[]> {
  const rows = await db.list(mistakesCollectionPath(uid), { field: 'status', op: '==', value: 'due_lecture' });
  return rows.map((row) => MistakeSchema.parse(row.data) as Mistake);
}

/** 한 사용자의 그날 잡을 만든다. 이미 있으면 'existing', 재료가 없으면 'no_material'. */
export async function createJobForUser(deps: JobCreateDeps, uid: string, date: KstDate): Promise<'created' | 'existing' | 'no_material'> {
  const path = lectureJobDocPath(uid, date);
  if ((await deps.db.get(path)) !== null) return 'existing';
  const materials = selectMaterials(await listDueLecture(deps.db, uid), jobCreateCutoff(date).getTime());
  if (materials.length === 0) return 'no_material';
  return deps.db.runTransaction(async (tx) => {
    if ((await tx.get(path)) !== null) return 'existing';
    assertTransition('SM-3', null, 'pending', { due_normal_call_count: materials.length });
    txCreateValidated(tx, LectureJobSchema, path, newLectureJob(uid, date, materials.map((mistake) => mistake.mistake_id), deps.clock.now()));
    return 'created';
  });
}

/** 활성 계정마다 그날 잡을 만든다. 04:00 전이면 아무것도 읽지 않는다. */
export async function createDailyJobs(deps: JobCreateDeps): Promise<JobCreateResult> {
  const now = deps.clock.now();
  const date = kstDate(now);
  const result: JobCreateResult = { date, window_open: false, created: 0, existing: 0, no_material: 0 };
  if (now.getTime() < jobCreateCutoff(date).getTime()) return result;
  result.window_open = true;
  const accounts = await deps.db.list(ACCOUNTS_COLLECTION);
  for (const account of accounts) {
    if (account.data.status === 'disabled') continue;
    const outcome = await createJobForUser(deps, account.id, date);
    if (outcome === 'created') result.created += 1;
    else if (outcome === 'existing') result.existing += 1;
    else result.no_material += 1;
  }
  return result;
}
