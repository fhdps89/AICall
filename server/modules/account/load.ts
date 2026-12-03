import type { Db } from '../../lib/firestore.js';
import { AccountSchema } from '../../lib/schema/index.js';
import type { Account } from '../../../shared/types/entities.js';
import { accountDocPath } from './paths.js';

/** accounts/{uid} 읽기 1회. 없으면 null. 저장된 값이 스키마와 다르면 던진다(조용히 통과시키지 않는다). */
export async function loadAccount(db: Db, uid: string): Promise<Account | null> {
  const data = await db.get(accountDocPath(uid));
  return data === null ? null : AccountSchema.parse(data);
}
