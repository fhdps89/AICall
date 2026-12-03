import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import { DocumentAlreadyExistsError, txCreateValidated, type Db } from '../../lib/firestore.js';
import { BetaInviteSchema } from '../../lib/schema/index.js';
import { alreadyExists } from './errors.js';
import { ACCOUNTS_COLLECTION, betaInvitePath } from './paths.js';

/**
 * beta_invites/{email_lower} 생성 1건(API-50). 이메일은 소문자로 정규화한 값을 넘긴다.
 * 이미 초대가 있거나, 같은 이메일의 계정(주로 test 계정, ADR-005)이 이미 있으면 ALREADY_EXISTS.
 * 계정 확인은 accounts 컬렉션의 `email` 같음 질의(컬렉션 그룹 질의 아님)이고, 초대 생성과 한 트랜잭션이다.
 */
export async function createBetaInvite(db: Db, clock: Clock, emailLower: string): Promise<void> {
  try {
    await db.runTransaction(async (tx) => {
      if ((await tx.countWhere(ACCOUNTS_COLLECTION, 'email', emailLower)) > 0) {
        throw alreadyExists();
      }
      txCreateValidated(tx, BetaInviteSchema, betaInvitePath(emailLower), {
        email_lower: emailLower,
        created_at: Timestamp.fromDate(clock.now()),
      });
    });
  } catch (error) {
    if (error instanceof DocumentAlreadyExistsError) {
      throw alreadyExists();
    }
    throw error;
  }
}
