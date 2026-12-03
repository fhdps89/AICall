import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore, type Timestamp, type Transaction } from 'firebase-admin/firestore';
import type { RequestHandler } from 'express';
import type { z } from 'zod';
import type { Clock } from '../adapters/clock.js';
import type { AccountKind } from '../../shared/types/common.js';
import { log, type LogOptions } from '../logger.js';

export type DocData = Record<string, unknown>;

// ---------------------------------------------------------------------------
// 오류
// ---------------------------------------------------------------------------

export class DocumentAlreadyExistsError extends Error {
  readonly code = 'ALREADY_EXISTS';
  constructor(readonly path: string) {
    super('document already exists');
    this.name = 'DocumentAlreadyExistsError';
  }
}

export class DocumentNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(readonly path: string) {
    super('document not found');
    this.name = 'DocumentNotFoundError';
  }
}

/** 검증 실패 한 건. 필드 경로와 Zod 코드만 남기고 메시지·받은 값(received 등)은 버린다. */
export interface SafeIssue {
  path: Array<string | number>;
  code: string;
}

const issuePath = (issue: SafeIssue): string => issue.path.join('.') || '(root)';

/** 스키마 검증 실패. 값은 넣지 않고 필드 경로와 사유 코드만 담는다(PII 방지). 문서 경로는 `path` 속성에만 둔다. */
export class SchemaValidationError extends Error {
  readonly code = 'SCHEMA_VALIDATION';
  readonly issues: SafeIssue[];
  constructor(
    readonly path: string,
    issues: readonly z.ZodIssue[],
  ) {
    const safe = issues.map((issue): SafeIssue => ({ path: [...issue.path], code: issue.code }));
    super(`schema validation failed: ${safe.map((issue) => `${issuePath(issue)}: ${issue.code}`).join('; ')}`);
    this.issues = safe;
    this.name = 'SchemaValidationError';
  }
}

/** GET/HEAD 요청 안에서 쓰기를 시도했을 때. 내부 Db에는 닿지 않는다. */
export class WriteOnGetError extends Error {
  readonly code = 'WRITE_ON_GET';
  constructor(
    readonly method: string,
    readonly op: string,
  ) {
    super(`write blocked on ${method} request: ${op}`);
    this.name = 'WriteOnGetError';
  }
}

export class OwnershipError extends Error {
  readonly code = 'OWNERSHIP_VIOLATION';
  constructor(readonly keys: string[]) {
    super(`patch contains fields outside the owned list: ${keys.join(', ')}`);
    this.name = 'OwnershipError';
  }
}

// ---------------------------------------------------------------------------
// 소유권 (§2.3)
// ---------------------------------------------------------------------------

/** 모듈이 자기 소유 필드 K만 쓰도록 타입 수준에서 강제한다. */
export type OwnedPatch<T, K extends keyof T> = Pick<Partial<T>, K>;

/** 런타임 방어선: 소유 목록 밖의 키가 하나라도 있으면 던진다. */
export function assertOwnedKeys(patch: object, ownedKeys: readonly string[]): void {
  const owned = new Set(ownedKeys);
  const foreign = Object.keys(patch).filter((key) => !owned.has(key));
  if (foreign.length > 0) {
    throw new OwnershipError(foreign);
  }
}

// ---------------------------------------------------------------------------
// 좁은 Db 인터페이스
// ---------------------------------------------------------------------------

/** 컬렉션 바로 아래 문서를 필드 하나의 같음 조건으로 세는 질의. 컬렉션 그룹 질의는 쓰지 않는다. */
export type CountValue = string | number | boolean;

export interface DbTransaction {
  get(path: string): Promise<DocData | null>;
  /** 읽기다(모든 쓰기보다 먼저 호출). */
  countWhere(collectionPath: string, field: string, value: CountValue): Promise<number>;
  create(path: string, data: DocData): void;
  set(path: string, data: DocData): void;
  update(path: string, patch: DocData): void;
}

/**
 * 컬렉션 하나(직계 문서만, 컬렉션 그룹 아님)를 읽는 질의. 필터는 필드 하나의 동등·범위 비교 하나뿐이라 단일 필드 자동 인덱스로 충분하다.
 * 범위 비교는 그 필드가 없거나 null인 문서를 돌려주지 않는다(Firestore와 같다). Timestamp는 시각으로 비교한다.
 */
export interface ListFilter {
  field: string;
  op: '==' | '<=' | '>=';
  value: string | number | boolean | Timestamp | null;
}

export interface ListedDoc {
  id: string;
  data: DocData;
}

export interface Db {
  get(path: string): Promise<DocData | null>;
  /** 문서 ID 오름차순. 필터가 없으면 컬렉션 전체이므로 문서 수가 작은 컬렉션(accounts 등)에만 쓴다. */
  list(collectionPath: string, filter?: ListFilter): Promise<ListedDoc[]>;
  countWhere(collectionPath: string, field: string, value: CountValue): Promise<number>;
  /** 이미 있으면 DocumentAlreadyExistsError. */
  create(path: string, data: DocData): Promise<void>;
  set(path: string, data: DocData): Promise<void>;
  /** 없으면 DocumentNotFoundError. 최상위 필드만 병합한다. */
  update(path: string, patch: DocData): Promise<void>;
  delete(path: string): Promise<void>;
  /** 모든 tx.get()을 끝낸 뒤에만 쓴다(Read-Before-Write 불변식). */
  runTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T>;
}

/** 다중 모듈 트랜잭션에서 소유 모듈의 write*() 함수에 넘기는 문맥. */
export interface TxContext {
  tx: DbTransaction;
  clock: Clock;
}

// ---------------------------------------------------------------------------
// Admin SDK 어댑터 (import 때는 아무것도 초기화하지 않는다)
// ---------------------------------------------------------------------------

const GRPC_NOT_FOUND = 5;
const GRPC_ALREADY_EXISTS = 6;

function mapAdminError(error: unknown, path: string): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === GRPC_ALREADY_EXISTS || code === 'already-exists') {
    return new DocumentAlreadyExistsError(path);
  }
  if (code === GRPC_NOT_FOUND || code === 'not-found') {
    return new DocumentNotFoundError(path);
  }
  return error;
}

function adminTransaction(firestore: Firestore, t: Transaction): DbTransaction {
  return {
    async get(path) {
      const snapshot = await t.get(firestore.doc(path));
      return snapshot.exists ? (snapshot.data() as DocData) : null;
    },
    async countWhere(collectionPath, field, value) {
      const snapshot = await t.get(firestore.collection(collectionPath).where(field, '==', value).count());
      return snapshot.data().count;
    },
    create(path, data) {
      t.create(firestore.doc(path), data);
    },
    set(path, data) {
      t.set(firestore.doc(path), data);
    },
    update(path, patch) {
      t.update(firestore.doc(path), patch);
    },
  };
}

export function createAdminDb(firestore: Firestore): Db {
  return {
    async get(path) {
      const snapshot = await firestore.doc(path).get();
      return snapshot.exists ? (snapshot.data() as DocData) : null;
    },
    async countWhere(collectionPath, field, value) {
      const snapshot = await firestore.collection(collectionPath).where(field, '==', value).count().get();
      return snapshot.data().count;
    },
    async list(collectionPath, filter) {
      const collection = firestore.collection(collectionPath);
      const query = filter ? collection.where(filter.field, filter.op, filter.value) : collection;
      const snapshot = await query.get();
      return snapshot.docs
        .map((doc) => ({ id: doc.id, data: doc.data() as DocData }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    async create(path, data) {
      try {
        await firestore.doc(path).create(data);
      } catch (error) {
        throw mapAdminError(error, path);
      }
    },
    async set(path, data) {
      await firestore.doc(path).set(data);
    },
    async update(path, patch) {
      try {
        await firestore.doc(path).update(patch);
      } catch (error) {
        throw mapAdminError(error, path);
      }
    },
    async delete(path) {
      await firestore.doc(path).delete();
    },
    async runTransaction(fn) {
      return firestore.runTransaction(async (t) => fn(adminTransaction(firestore, t)));
    },
  };
}

let adminFirestore: Firestore | undefined;

/**
 * 서비스 계정 JSON(문자열)으로 Admin Firestore를 한 번만 초기화한다. 처음 필요할 때 부르며 import 때는 호출되지 않는다.
 * `ignoreUndefinedProperties: true` (§2.3).
 */
export function initAdminFirestore(serviceAccountJson: string): Firestore {
  if (adminFirestore) {
    return adminFirestore;
  }
  const existing = getApps().find((candidate) => candidate.name === 'onecall-v2');
  let app = existing;
  if (!app) {
    let credentials: unknown;
    try {
      credentials = JSON.parse(serviceAccountJson);
    } catch {
      // 파서 오류에는 입력 일부가 들어갈 수 있다. cause도 입력 문구도 남기지 않는다.
      throw new Error('service account JSON is not valid JSON');
    }
    app = initializeApp({ credential: cert(credentials as Parameters<typeof cert>[0]) }, 'onecall-v2');
  }
  const firestore = getFirestore(app);
  // 이미 만들어진 앱의 Firestore는 settings()를 다시 부르면 던지므로, 이 호출이 앱을 만들었을 때만 건다.
  if (!existing) {
    firestore.settings({ ignoreUndefinedProperties: true });
  }
  adminFirestore = firestore;
  return firestore;
}

// ---------------------------------------------------------------------------
// 요청별 계측 (FirestoreMeter)
// ---------------------------------------------------------------------------

/**
 * 요청 하나의 Firestore 읽기·쓰기 횟수. 문서 하나를 읽거나 쓰는 호출 1번이 1회다.
 * 트랜잭션 안의 tx.get/create/set/update도 같은 규칙으로 센다(트랜잭션 재시도는 시도마다 센다).
 */
export class RequestMeter {
  fs_reads = 0;
  fs_writes = 0;

  constructor(public method: string) {}

  /** GET·HEAD는 상태를 바꾸면 안 된다(§1.4). */
  get readOnly(): boolean {
    const method = this.method.toUpperCase();
    return method === 'GET' || method === 'HEAD';
  }

  logFields(): { fs_reads: number; fs_writes: number } {
    return { fs_reads: this.fs_reads, fs_writes: this.fs_writes };
  }
}

/**
 * Db를 감싸 읽기·쓰기를 세고, 읽기 전용 메서드에서는 쓰기를 내부 Db에 닿기 전에 WriteOnGetError로 막는다.
 * 센 시점은 내부 Db 호출 직전이다(내부에서 실패한 시도도 한 번으로 센다). 막힌 쓰기는 세지 않는다.
 */
export class MeteredDb implements Db {
  constructor(
    private readonly inner: Db,
    private readonly meter: RequestMeter,
  ) {}

  private beforeRead(): void {
    this.meter.fs_reads += 1;
  }

  private beforeWrite(op: string): void {
    if (this.meter.readOnly) {
      throw new WriteOnGetError(this.meter.method, op);
    }
    this.meter.fs_writes += 1;
  }

  async get(path: string): Promise<DocData | null> {
    this.beforeRead();
    return this.inner.get(path);
  }

  /** 질의는 돌려준 문서 수만큼 읽기로 센다(결과가 없어도 1회, Firestore 과금과 같다). */
  async list(collectionPath: string, filter?: ListFilter): Promise<ListedDoc[]> {
    const docs = await this.inner.list(collectionPath, filter);
    this.meter.fs_reads += Math.max(1, docs.length);
    return docs;
  }

  /** 집계 질의는 읽기 1회로 센다(Firestore 과금도 인덱스 항목 1000개당 읽기 1회). */
  async countWhere(collectionPath: string, field: string, value: CountValue): Promise<number> {
    this.beforeRead();
    return this.inner.countWhere(collectionPath, field, value);
  }

  async create(path: string, data: DocData): Promise<void> {
    this.beforeWrite('create');
    return this.inner.create(path, data);
  }

  async set(path: string, data: DocData): Promise<void> {
    this.beforeWrite('set');
    return this.inner.set(path, data);
  }

  async update(path: string, patch: DocData): Promise<void> {
    this.beforeWrite('update');
    return this.inner.update(path, patch);
  }

  async delete(path: string): Promise<void> {
    this.beforeWrite('delete');
    return this.inner.delete(path);
  }

  async runTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
    return this.inner.runTransaction(async (tx) =>
      fn({
        get: (path) => {
          this.beforeRead();
          return tx.get(path);
        },
        countWhere: (collectionPath, field, value) => {
          this.beforeRead();
          return tx.countWhere(collectionPath, field, value);
        },
        create: (path, data) => {
          this.beforeWrite('tx.create');
          tx.create(path, data);
        },
        set: (path, data) => {
          this.beforeWrite('tx.set');
          tx.set(path, data);
        },
        update: (path, patch) => {
          this.beforeWrite('tx.update');
          tx.update(path, patch);
        },
      }),
    );
  }
}

export interface MeterMiddlewareOptions {
  clock: Clock;
  sink?: LogOptions['sink'];
  /** 주면 요청 로그 extra에 `version`을 넣는다(§1.4 로그 규약, S1-3 수용 기준 5). */
  version?: string;
}

/** 핸들러가 `res.locals`에 남겨 요청 로그에 실리는 값. 로거가 금지 키를 제거하고 `*uid` 값은 해시한다. */
export interface RequestLogLocals {
  accountKind?: AccountKind;
  logExtra?: Record<string, unknown>;
  /** `logBaseUrl`이 마운트 지점에서 적어 둔 `req.baseUrl`. 응답 때는 Express가 baseUrl을 되돌려 놓아 쓸 수 없다. */
  logBaseUrl?: string;
}

/**
 * `app.use('/api', logBaseUrl, ...)`처럼 마운트 맨 앞에 둔다. 마운트 접두사(`req.baseUrl`)를 요청 로그용으로 기억한다.
 * 미들웨어가 응답을 끊은 요청(401·403·404)도 `/api`·`/internal`로 구분해 남기기 위해서다.
 */
export const logBaseUrl: RequestHandler = (req, res, next) => {
  (res.locals as RequestLogLocals).logBaseUrl = req.baseUrl;
  next();
};

/**
 * 요청마다 RequestMeter를 만들어 res.locals.meter에 붙이고, 응답이 끝나면 로그 한 줄을 남긴다.
 * 핸들러는 `new MeteredDb(db, res.locals.meter)`로 감싼 Db를 쓴다.
 */
export function meterMiddleware(options: MeterMiddlewareOptions): RequestHandler {
  const { clock, sink } = options;
  return (req, res, next) => {
    const meter = new RequestMeter(req.method);
    const startedMs = clock.now().getTime();
    res.locals.meter = meter;
    res.on('finish', () => {
      const locals = res.locals as RequestLogLocals;
      // 원본 경로에는 이메일·id 같은 값이 들어갈 수 있어 절대 남기지 않는다. 마운트 접두사 + 라우트 템플릿만 쓰고,
      // 라우트가 매칭되지 않았으면(미들웨어에서 끊긴 요청 포함) 접두사만, 접두사도 없으면 '(unmatched)'.
      const baseUrl = locals.logBaseUrl ?? req.baseUrl;
      const route: unknown = req.route?.path;
      const path =
        req.route === undefined
          ? baseUrl || '(unmatched)'
          : `${baseUrl}${typeof route === 'string' ? route : String(route)}`;
      log(
        {
          stage: 'request',
          status: String(res.statusCode),
          account_kind: locals.accountKind ?? null,
          latency_ms: clock.now().getTime() - startedMs,
          extra: {
            method: req.method,
            path,
            ...meter.logFields(),
            ...(options.version !== undefined ? { version: options.version } : {}),
            ...locals.logExtra,
          },
        },
        { clock, ...(sink ? { sink } : {}) },
      );
    });
    next();
  };
}

// ---------------------------------------------------------------------------
// 검증 쓰기: Zod strict 검증을 통과해야만 Db에 닿는다
// ---------------------------------------------------------------------------

function validate<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, path: string, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new SchemaValidationError(path, result.error.issues);
  }
  return result.data;
}

function validatePartial<S extends z.AnyZodObject>(schema: S, path: string, patch: unknown): Partial<z.output<S>> {
  if (typeof patch === 'object' && patch !== null && !Array.isArray(patch) && Object.keys(patch).length === 0) {
    // 빈 패치는 Firestore update()가 거부하는 호출이다. db에 닿기 전에 여기서 막는다.
    throw new SchemaValidationError(path, [{ code: 'custom', path: [], message: 'empty patch' }]);
  }
  const result = schema.partial().safeParse(patch);
  if (!result.success) {
    throw new SchemaValidationError(path, result.error.issues);
  }
  return result.data as Partial<z.output<S>>;
}

export async function createValidated<T extends DocData>(
  db: Db,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  path: string,
  data: unknown,
): Promise<T> {
  const valid = validate(schema, path, data);
  await db.create(path, valid);
  return valid;
}

export async function setValidated<T extends DocData>(
  db: Db,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  path: string,
  data: unknown,
): Promise<T> {
  const valid = validate(schema, path, data);
  await db.set(path, valid);
  return valid;
}

/** 부분 갱신: 스키마의 모든 필드를 선택으로 바꾼 strict 검증(알 수 없는 키는 거부). */
export async function updateValidated<S extends z.AnyZodObject>(
  db: Db,
  schema: S,
  path: string,
  patch: unknown,
): Promise<Partial<z.output<S>>> {
  const valid = validatePartial(schema, path, patch);
  await db.update(path, valid as DocData);
  return valid;
}

/** 트랜잭션 안 검증 쓰기(동기). 커밋 직전에 검증이 끝나도록 write 호출 직전에 검증한다. */
export function txCreateValidated<T extends DocData>(
  tx: DbTransaction,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  path: string,
  data: unknown,
): T {
  const valid = validate(schema, path, data);
  tx.create(path, valid);
  return valid;
}

export function txSetValidated<T extends DocData>(
  tx: DbTransaction,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  path: string,
  data: unknown,
): T {
  const valid = validate(schema, path, data);
  tx.set(path, valid);
  return valid;
}

export function txUpdateValidated<S extends z.AnyZodObject>(
  tx: DbTransaction,
  schema: S,
  path: string,
  patch: unknown,
): Partial<z.output<S>> {
  const valid = validatePartial(schema, path, patch);
  tx.update(path, valid as DocData);
  return valid;
}
