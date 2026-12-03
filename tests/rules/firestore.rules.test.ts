import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from 'firebase/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;

// S1-2: 클라이언트 SDK 직접 읽기·쓰기는 전부 PERMISSION_DENIED(전면 거부)다. 서버(Admin SDK)만 규칙을 우회한다.
const DOCUMENT_PATHS = [
  'accounts/u1',
  'accounts/u1/push_subs/hash1',
  'accounts/u1/progress/us_travel',
  'accounts/u1/plan/us_travel',
  'accounts/u1/plan_changes/c1',
  'accounts/u1/coach_memories/m1',
  'accounts/u1/coach_messages/m1',
  'accounts/u1/calls/call1',
  'accounts/u1/calls/call1/transcript/main',
  'accounts/u1/calls/call1/recording/main',
  'accounts/u1/asked_phrases/a1',
  'accounts/u1/mistakes/m1',
  'accounts/u1/lectures/2026-12-03',
  'beta_invites/friend@example.test',
  'usage_daily/u1_2026-12-03',
  'ops_alerts/2026-12-03_QUOTA_90',
  'system_state/main',
  'system_state/drive',
  'media_audit/a1',
  'lecture_jobs/u1_2026-12-03',
  // 규칙에 없는 컬렉션도 막혀야 한다.
  'anything_else/x',
];

const COLLECTION_PATHS = ['accounts', 'accounts/u1/calls', 'beta_invites', 'usage_daily', 'ops_alerts', 'system_state', 'media_audit', 'lecture_jobs'];

describe.skipIf(!EMULATOR_HOST)('firestore.rules: deny-all for client SDKs (needs FIRESTORE_EMULATOR_HOST; run `npm run test:rules`)', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const [host, port] = (EMULATOR_HOST as string).split(':');
    testEnv = await initializeTestEnvironment({
      projectId: 'demo-onecall-rules',
      firestore: {
        rules: readFileSync(path.join(REPO_ROOT, 'firestore.rules'), 'utf8'),
        host: host as string,
        port: Number(port),
      },
    });
    // 서버(Admin) 쪽 쓰기를 흉내 내 문서를 미리 만들어 둔다. 읽기·갱신·삭제 거부가 "문서가 없어서"가 아님을 보이기 위해서다.
    await testEnv.withSecurityRulesDisabled(async (context) => {
      for (const documentPath of DOCUMENT_PATHS) {
        await setDoc(doc(context.firestore(), documentPath), { seeded: true });
      }
    });
  });

  afterAll(async () => {
    await testEnv?.cleanup();
  });

  const contexts: Array<[string, () => RulesTestContext]> = [
    ['unauthenticated', () => testEnv.unauthenticatedContext()],
    ['authenticated as the document owner', () => testEnv.authenticatedContext('u1')],
    ['authenticated as another user', () => testEnv.authenticatedContext('intruder')],
  ];

  for (const [label, makeContext] of contexts) {
    describe(label, () => {
      for (const documentPath of DOCUMENT_PATHS) {
        it(`denies get/set/update/delete on ${documentPath}`, async () => {
          const db = makeContext().firestore();
          const ref = doc(db, documentPath);
          await assertFails(getDoc(ref));
          await assertFails(setDoc(ref, { value: 1 }));
          await assertFails(updateDoc(ref, { value: 2 }));
          await assertFails(deleteDoc(ref));
        });
      }

      for (const collectionPath of COLLECTION_PATHS) {
        it(`denies list and add on ${collectionPath}`, async () => {
          const db = makeContext().firestore();
          await assertFails(getDocs(collection(db, collectionPath)));
          await assertFails(addDoc(collection(db, collectionPath), { value: 1 }));
        });
      }
    });
  }

  it('leaves the seeded documents untouched', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      for (const documentPath of DOCUMENT_PATHS) {
        const snapshot = await getDoc(doc(context.firestore(), documentPath));
        expect(snapshot.data(), documentPath).toEqual({ seeded: true });
      }
    });
  });
});
