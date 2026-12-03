import { Timestamp } from 'firebase-admin/firestore';
import { createValidated } from '../../server/lib/firestore.js';
import { BetaInviteSchema } from '../../server/lib/schema/index.js';
import type { CurriculumId } from '../../shared/types/common.js';
import type { AuthedRequest, TestEnv } from './createTestEnv.js';

/** 초대 명단에 직접 넣는다(내부 API를 거치지 않는 시딩). 이메일은 소문자로 넣는다. */
export async function seedInvite(env: TestEnv, email: string): Promise<void> {
  const emailLower = email.trim().toLowerCase();
  await createValidated(env.store, BetaInviteSchema, `beta_invites/${emailLower}`, {
    email_lower: emailLower,
    created_at: Timestamp.fromDate(env.clock.now()),
  });
}

/** 초대한 뒤 API-02로 실제 가입까지 마친 클라이언트를 돌려준다. */
export async function signUpReal(
  env: TestEnv,
  uid: string,
  email: string,
  curriculum: CurriculumId = 'us_travel',
): Promise<AuthedRequest> {
  await seedInvite(env, email);
  const client = await env.authedRequest(uid, { email });
  const response = await client.post('/api/account', { curriculum });
  if (response.status !== 201) {
    throw new Error(`signup failed: ${response.status}`);
  }
  return client;
}
