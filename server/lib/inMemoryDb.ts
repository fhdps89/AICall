import {
  DocumentAlreadyExistsError,
  DocumentNotFoundError,
  type CountValue,
  type Db,
  type DbTransaction,
  type DocData,
  type ListFilter,
  type ListedDoc,
} from './firestore.js';

const MAX_TRANSACTION_ATTEMPTS = 5;

export type WriteOp = 'create' | 'set' | 'update' | 'delete';

export interface WriteRecord {
  op: WriteOp;
  path: string;
  data?: DocData;
}

// Timestamp·Date 같은 클래스 인스턴스는 그대로 두고, 배열과 순수 객체만 복사한다.
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return cloneData(value as DocData);
  }
  return value;
}

function cloneData(data: DocData): DocData {
  const out: DocData = {};
  for (const [key, value] of Object.entries(data)) {
    // Admin SDK의 ignoreUndefinedProperties와 같게 undefined 필드는 버린다.
    if (value !== undefined) {
      out[key] = cloneValue(value);
    }
  }
  return out;
}

// Timestamp는 toMillis()로 비교한다. 범위 비교는 값이 없거나 null이거나 종류가 다른 문서를 제외한다(Firestore와 같다).
function comparable(value: unknown): number | string | boolean | null | undefined {
  if (typeof value === 'object' && value !== null && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean' || value === null) {
    return value;
  }
  return undefined;
}

function matchesFilter(actual: unknown, filter: ListFilter): boolean {
  const left = comparable(actual);
  const right = comparable(filter.value);
  if (filter.op === '==') {
    return left !== undefined && left === right;
  }
  if (left === null || left === undefined || right === null || right === undefined || typeof left !== typeof right) {
    return false;
  }
  return filter.op === '<=' ? left <= right : left >= right;
}

function assertDocPath(path: string): void {
  const segments = path.split('/');
  if (segments.length % 2 !== 0 || segments.some((segment) => segment.length === 0)) {
    throw new Error(`invalid document path: ${path}`);
  }
}

/**
 * 테스트용 Db. 쓰기 기록(`writes`)을 남기고 create-이미 있으면 실패, update-없으면 실패를 지킨다.
 * update는 최상위 필드만 병합한다(점 표기 필드 경로는 지원하지 않는다).
 * 트랜잭션은 쓰기를 모아 커밋 때 한꺼번에 적용하며, 하나라도 실패하면 아무것도 적용하지 않는다.
 * Firestore처럼 쓰기 뒤의 tx.get()은 거부한다.
 * 트랜잭션은 낙관적 동시성도 흉내 낸다: 읽은 문서가 커밋 전에 다른 쓰기로 바뀌었으면 함수를 처음부터 다시 실행한다(최대 5회).
 * 단, 집계(countWhere) 읽기는 이 충돌 검사에 들지 않는다(집계 상한의 동시성 보호는 에뮬레이터·실서비스에서만 확인할 수 있다).
 */
export class InMemoryDb implements Db {
  private readonly docs = new Map<string, DocData>();
  private readonly log: WriteRecord[] = [];
  /** 문서별 쓰기 횟수. 트랜잭션이 읽은 뒤 바뀌었는지 보는 데 쓴다. */
  private readonly versions = new Map<string, number>();

  /** 성공적으로 적용된 쓰기만 순서대로 담긴다. */
  get writes(): readonly WriteRecord[] {
    return this.log;
  }

  resetWrites(): void {
    this.log.length = 0;
  }

  /** 문서 하나를 읽는다(읽기 계측과 무관한 검사용). */
  peek(path: string): DocData | null {
    const doc = this.docs.get(path);
    return doc ? cloneData(doc) : null;
  }

  /** 컬렉션 바로 아래 문서 수. */
  count(collectionPath: string): number {
    const prefix = `${collectionPath}/`;
    let total = 0;
    for (const path of this.docs.keys()) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/')) {
        total += 1;
      }
    }
    return total;
  }

  /** 컬렉션 바로 아래 문서 중 `field === value`인 수. */
  peekCountWhere(collectionPath: string, field: string, value: CountValue): number {
    const prefix = `${collectionPath}/`;
    let total = 0;
    for (const [path, doc] of this.docs) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes('/') && doc[field] === value) {
        total += 1;
      }
    }
    return total;
  }

  paths(): string[] {
    return [...this.docs.keys()].sort();
  }

  async get(path: string): Promise<DocData | null> {
    assertDocPath(path);
    return this.peek(path);
  }

  async countWhere(collectionPath: string, field: string, value: CountValue): Promise<number> {
    return this.peekCountWhere(collectionPath, field, value);
  }

  async list(collectionPath: string, filter?: ListFilter): Promise<ListedDoc[]> {
    const prefix = `${collectionPath}/`;
    const found: ListedDoc[] = [];
    for (const [path, doc] of this.docs) {
      if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) {
        continue;
      }
      if (filter === undefined || matchesFilter(doc[filter.field], filter)) {
        found.push({ id: path.slice(prefix.length), data: cloneData(doc) });
      }
    }
    return found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async create(path: string, data: DocData): Promise<void> {
    this.apply([{ op: 'create', path, data }]);
  }

  async set(path: string, data: DocData): Promise<void> {
    this.apply([{ op: 'set', path, data }]);
  }

  async update(path: string, patch: DocData): Promise<void> {
    this.apply([{ op: 'update', path, data: patch }]);
  }

  async delete(path: string): Promise<void> {
    this.apply([{ op: 'delete', path }]);
  }

  async runTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const pending: WriteRecord[] = [];
      const readVersions = new Map<string, number>();
      const tx: DbTransaction = {
        get: async (path) => {
          if (pending.length > 0) {
            throw new Error('Firestore transactions require all reads to be executed before all writes');
          }
          readVersions.set(path, this.versions.get(path) ?? 0);
          return this.get(path);
        },
        countWhere: async (collectionPath, field, value) => {
          if (pending.length > 0) {
            throw new Error('Firestore transactions require all reads to be executed before all writes');
          }
          return this.peekCountWhere(collectionPath, field, value);
        },
        create: (path, data) => {
          pending.push({ op: 'create', path, data });
        },
        set: (path, data) => {
          pending.push({ op: 'set', path, data });
        },
        update: (path, patch) => {
          pending.push({ op: 'update', path, data: patch });
        },
      };
      const result = await fn(tx);
      const conflict = [...readVersions].some(([path, version]) => (this.versions.get(path) ?? 0) !== version);
      if (!conflict) {
        this.apply(pending);
        return result;
      }
      if (attempt >= MAX_TRANSACTION_ATTEMPTS) {
        throw new Error('transaction aborted: too much contention');
      }
    }
  }

  // 먼저 사본에 전부 적용해 보고, 끝까지 성공해야 실제 저장소와 기록에 반영한다.
  private apply(records: WriteRecord[]): void {
    const staged = new Map(this.docs);
    const applied: WriteRecord[] = [];
    for (const record of records) {
      assertDocPath(record.path);
      const existing = staged.get(record.path);
      const data = record.data ? cloneData(record.data) : undefined;
      switch (record.op) {
        case 'create':
          if (existing) {
            throw new DocumentAlreadyExistsError(record.path);
          }
          staged.set(record.path, data ?? {});
          break;
        case 'set':
          staged.set(record.path, data ?? {});
          break;
        case 'update':
          if (!existing) {
            throw new DocumentNotFoundError(record.path);
          }
          staged.set(record.path, { ...existing, ...(data ?? {}) });
          break;
        case 'delete':
          staged.delete(record.path);
          break;
      }
      applied.push(data ? { op: record.op, path: record.path, data } : { op: record.op, path: record.path });
    }
    this.docs.clear();
    for (const [path, doc] of staged) {
      this.docs.set(path, doc);
    }
    this.log.push(...applied);
    for (const record of applied) {
      this.versions.set(record.path, (this.versions.get(record.path) ?? 0) + 1);
    }
  }
}
