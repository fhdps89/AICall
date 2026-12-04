import { Timestamp } from 'firebase-admin/firestore';
import type { CoachMemory } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { txCreateValidated, type Db, type DbTransaction } from '../../lib/firestore.js';
import { CoachMemorySchema } from '../../lib/schema/index.js';
import { newUlid } from '../../lib/ulid.js';
import { memoryNotFound } from './errors.js';
import { coachMemoriesCollectionPath, coachMemoryDocPath } from './paths.js';

/** 계정당 코치 기억 최대 수. [제안치] */
export const MAX_COACH_MEMORIES = 20;
/** 기억 한 항목 최대 글자 수. [제안치] */
export const MAX_MEMORY_CHARS = 200;

const REMEMBER_RE = /기억해\s*(줘|주세요|둬|두세요)?/;

/** 코치 기억 전체(생성 순). 다음 채팅 프롬프트는 이 목록만 쓴다(지운 항목은 문서가 없어 자동으로 빠진다). */
export async function listMemories(db: Pick<Db, 'list'>, uid: string): Promise<CoachMemory[]> {
  const docs = await db.list(coachMemoriesCollectionPath(uid));
  return docs
    .map((d) => CoachMemorySchema.parse(d.data) as CoachMemory)
    .sort((a, b) => a.created_at.toMillis() - b.created_at.toMillis() || a.memory_id.localeCompare(b.memory_id));
}

/**
 * 사용자가 「…기억해 줘」라고 직접 말한 내용만 기억으로 남긴다(모델에는 쓰기 도구가 없다).
 * 종류는 한국어 단서로 고른다: 좋아/싫어/선호 → preference, 약해/어려워/헷갈 → weakness, 나머지 → constraint. [제안치]
 */
export function extractMemoryRequest(text: string): { kind: CoachMemory['kind']; content: string } | null {
  if (typeof text !== 'string' || !REMEMBER_RE.test(text)) return null;
  const content = text.replace(REMEMBER_RE, '').replace(/[\s.,!?~]+$/u, '').trim().slice(0, MAX_MEMORY_CHARS);
  if (content.length === 0) return null;
  const kind: CoachMemory['kind'] = /좋아|싫어|선호/.test(content)
    ? 'preference'
    : /약해|어려워|어렵|헷갈/.test(content)
      ? 'weakness'
      : 'constraint';
  return { kind, content };
}

/** 트랜잭션 안 기억 생성(PlanModule 소유). 호출자는 모든 읽기를 끝낸 뒤 부른다. */
export function txCreateMemory(
  tx: DbTransaction,
  clock: Clock,
  uid: string,
  memory: { kind: CoachMemory['kind']; content: string },
): CoachMemory {
  const doc: CoachMemory = {
    memory_id: newUlid(clock),
    uid,
    kind: memory.kind,
    content: memory.content,
    created_at: Timestamp.fromDate(clock.now()),
  };
  txCreateValidated(tx, CoachMemorySchema, coachMemoryDocPath(uid, doc.memory_id), doc);
  return doc;
}

/** API-35 기억 항목 삭제(쓰기 1건). 없거나 남의 항목이면 404. */
export async function deleteMemory(db: Db, uid: string, memoryId: string): Promise<void> {
  const raw = await db.get(coachMemoryDocPath(uid, memoryId));
  if (raw === null) throw memoryNotFound();
  const memory = CoachMemorySchema.parse(raw) as CoachMemory;
  if (memory.uid !== uid) throw memoryNotFound();
  await db.delete(coachMemoryDocPath(uid, memoryId));
}
