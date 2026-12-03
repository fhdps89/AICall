import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { REAL_ACCOUNT_LIMIT } from '../../config/caps.js';
import { DocumentAlreadyExistsError, txCreateValidated, type Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { AccountSchema, CurriculumIdSchema } from '../../lib/schema/index.js';
import type { AccountKind, CurriculumId } from '../../../shared/types/common.js';
import type { Account } from '../../../shared/types/entities.js';
import { writeInitialPlan } from '../plan/write.js';
import { writeInitialProgress } from '../review/write.js';
import { accountLimit, alreadyExists, notInvited } from './errors.js';
import { ACCOUNTS_COLLECTION, accountDocPath, betaInvitePath } from './paths.js';

export const DEFAULT_TIMEZONE = 'Asia/Seoul';

export interface CreateAccountInput {
  uid: string;
  /** 소문자로 정규화한 이메일. */
  emailLower: string;
  kind: AccountKind;
  /** 가입 때 고른 목록. 두 목록 모두 빈 Progress와 기본 Plan이 만들어진다. */
  curriculum: CurriculumId;
}

/**
 * 계정 + 목록별 Progress 2 + Plan 2를 한 트랜잭션으로 만든다(쓰기 5건).
 *  - real: 이미 계정이 있으면 ALREADY_EXISTS, 없으면 초대 명단 확인(NOT_INVITED)과 real 계정 수 상한(ACCOUNT_LIMIT)을 본다.
 *  - test: 초대·상한 없이 만든다(상한 11에 들어가지 않는다, ADR-005). 단 같은 이메일의 초대가 있으면 ALREADY_EXISTS(실제 사용자를 test로 바꾸지 않는다).
 * Plan·Progress는 각 소유 모듈의 write 함수로만 쓴다(§2.4). 모든 읽기를 끝낸 뒤에 쓴다(Read-Before-Write).
 * 과 내용(goal_en 등)은 필요 없다. 목록 제목만으로 가입된다.
 */
export async function createAccountWithDefaults(db: Db, clock: Clock, input: CreateAccountInput): Promise<Account> {
  const { uid, emailLower, kind, curriculum } = input;
  try {
    return await db.runTransaction(async (tx) => {
      if ((await tx.get(accountDocPath(uid))) !== null) {
        throw alreadyExists();
      }
      const invite = await tx.get(betaInvitePath(emailLower));
      if (kind === 'test' && invite !== null) {
        throw alreadyExists();
      }
      if (kind === 'real') {
        if (invite === null) {
          throw notInvited();
        }
        // 컬렉션 그룹 질의가 아니라 accounts 컬렉션의 일반 질의다.
        if ((await tx.countWhere(ACCOUNTS_COLLECTION, 'kind', 'real')) >= REAL_ACCOUNT_LIMIT) {
          throw accountLimit();
        }
      }

      const now = clock.now();
      const stamp = Timestamp.fromDate(now);
      const account: Account = {
        uid,
        kind,
        email: emailLower,
        created_at: stamp,
        timezone: DEFAULT_TIMEZONE,
        recording_consent_at: null,
        recording_consent_version: null,
        active_curriculum: curriculum,
        active_curriculum_changed_at: stamp,
        last_seen_date: kstDate(now),
        status: 'active',
      };
      txCreateValidated(tx, AccountSchema, accountDocPath(uid), account);
      for (const curriculumId of CurriculumIdSchema.options) {
        writeInitialProgress({ tx, clock }, uid, curriculumId);
        writeInitialPlan({ tx, clock }, uid, curriculumId);
      }
      return account;
    });
  } catch (error) {
    // 동시에 같은 계정이 만들어진 경우(create 충돌)도 409로 돌려준다.
    if (error instanceof DocumentAlreadyExistsError) {
      throw alreadyExists();
    }
    throw error;
  }
}
