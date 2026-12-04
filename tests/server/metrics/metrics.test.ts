/**
 * S3-3 지표(API-21). 고정 데이터로 8대 지표(10행)를 원천 문서에서 계산하고, test 계정 기록이 0건 반영되는지,
 * 교정률이 LLM 원시값이 아니라 서버 졸업만 세는지, GET이 쓰기·컬렉션 그룹 질의 없이 끝나는지, 관리자 아니면 403인지 본다.
 * 시험 문장은 합성 고정 문장뿐이다(골든셋 원문·전사는 쓰지 않는다).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_SECRETS_S0_1, REQUIRED_SECRETS_V2_STARTUP, checkRequiredSecrets, parseMetricsAdminEmails } from '../../../server/config/env.js';
import { createValidated, setValidated, type Db, type ListFilter } from '../../../server/lib/firestore.js';
import { AskedPhraseSchema, LectureJobSchema, UsageDailySchema } from '../../../server/lib/schema/index.js';
import { newUlid } from '../../../server/lib/ulid.js';
import { usageDailyDocPath } from '../../../server/modules/call/paths.js';
import { METRIC_NAMES, type MetricName } from '../../../server/modules/metrics/compute.js';
import { getMetrics, isMetricsAdmin } from '../../../server/modules/metrics/metrics.js';
import { askedPhraseDocPath } from '../../../server/modules/review/paths.js';
import type { MetricsResponse } from '../../../shared/types/api.js';
import type { KstDate } from '../../../shared/types/common.js';
import type { Account, CallSession, LectureJob, MistakeEvent, RetrievalResult, UsageDaily } from '../../../shared/types/entities.js';
import { readCall, seedCall, seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type AuthedRequest, type TestEnv, type TestEnvOptions } from '../../helpers/createTestEnv.js';
import { clientFor, closeAll } from '../../helpers/endFixtures.js';
import { commit, known, mistakeOf, output, seedReviewableCall, turns, verbatim } from '../../helpers/reviewFixtures.js';

vi.setConfig({ testTimeout: 30_000 });
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ADMIN = 'admin@example.test';
// 지금: 2026-12-10 12:00 KST. 기본 기간은 2026-12-04 ~ 2026-12-10.
const NOW = '2026-12-10T03:00:00.000Z';

const envs: TestEnv[] = [];
const adminClients: AuthedRequest[] = [];
afterEach(async () => {
  await closeAll();
  await Promise.all(adminClients.splice(0).map((client) => client.close()));
  envs.splice(0).forEach((env) => env.dispose());
});
const makeEnv = (options: TestEnvOptions = {}): TestEnv => {
  const env = createTestEnv({ now: NOW, ...options });
  envs.push(env);
  return env;
};

/** 'YYYY-MM-DDTHH:mm'(KST) → Timestamp. */
const kst = (local: string): Timestamp => Timestamp.fromDate(new Date(`${local}:00+09:00`));
const ev = (at: string, callId: string | null, from: MistakeEvent['from'], to: MistakeEvent['to'], trigger: MistakeEvent['trigger']): MistakeEvent => ({
  at: kst(at),
  call_id: callId,
  from,
  to,
  trigger,
});
const rr = (mistakeId: string, outcome: RetrievalResult['outcome'], stage: RetrievalResult['stage'] = 1): RetrievalResult => ({
  mistake_id: mistakeId,
  stage: outcome === 'not_elicited' ? null : stage,
  outcome,
  evidence: outcome === 'not_elicited' ? '' : 'I would like to check in',
});

async function seedReal(env: TestEnv, uid: string, signup: string, overrides: Partial<Account> = {}): Promise<Account> {
  return env.seedAccount({ uid, kind: 'real', created_at: kst(signup), active_curriculum_changed_at: kst(signup), ...overrides });
}

/** 끝난 통화. 기본은 복기된 정상 통화. */
async function seedEnded(
  env: TestEnv,
  uid: string,
  callId: string,
  start: string,
  overrides: Partial<CallSession> & { duration_sec: number | null },
): Promise<CallSession> {
  const startedAt = kst(start);
  const duration = overrides.duration_sec;
  return seedCall(env, uid, {
    call_id: callId,
    account_kind: 'real',
    status: 'reviewed',
    end_reason: 'user_hangup',
    started_at: startedAt,
    ended_at: duration === null ? null : Timestamp.fromMillis(startedAt.toMillis() + duration * 1000),
    qualified: true,
    created_at: startedAt,
    ...overrides,
  });
}

async function seedJob(env: TestEnv, uid: string, date: KstDate, cost: number): Promise<void> {
  const job: LectureJob = {
    job_id: `${uid}_${date}`,
    uid,
    date,
    mistake_ids: [],
    status: 'ready',
    trigger: 'auto',
    attempt_no: 1,
    stage: 'done',
    lease_until: null,
    lease_epoch: 0,
    script_text: null,
    quiz_items: [],
    stage_attempts: 0,
    upload_attempts: 0,
    next_retry_at: null,
    last_error: null,
    cost_usd: cost,
    updated_at: Timestamp.fromDate(env.clock.now()),
  };
  await setValidated(env.store, LectureJobSchema, `lecture_jobs/${job.job_id}`, job);
}

async function seedCoach(env: TestEnv, uid: string, date: KstDate, coachCost: number, kind: 'real' | 'test'): Promise<void> {
  const row: UsageDaily = {
    uid,
    date,
    account_kind: kind,
    call_sec_used: 0,
    call_sec_refunded: 0,
    call_starts: 0,
    lecture_success: 0,
    tts_sec_success: 0,
    tts_sec_failed: 0,
    coach_msgs: 1,
    coach_cost_usd: coachCost,
    cap_429_count: 0,
    updated_at: Timestamp.fromDate(env.clock.now()),
  };
  await setValidated(env.store, UsageDailySchema, usageDailyDocPath(uid, date), row);
}

/**
 * 고정 데이터. real 계정 A·B·C·D(활성)와 E(disabled), test 계정 T(관리자 포함)의 기록.
 * 기대값은 각 지표 시험에 손으로 적었다.
 */
async function seedWorld(env: TestEnv): Promise<void> {
  const id = () => newUlid(env.clock);
  const [A1, A2, A3, A4, B1, C1, C2, C3] = [id(), id(), id(), id(), id(), id(), id(), id()];
  const [m1, m2, m3, m4, m5, m6, mc1, mc2, mc3] = [id(), id(), id(), id(), id(), id(), id(), id(), id()];
  const askedId = id();

  // A: 기간 첫날 가입, 오늘 접속. B: 12-08 가입, 가입 당일에만 통화. C: 기간 전 가입. D: 오늘 가입(통화 없음). E: disabled.
  await seedReal(env, 'uA', '2026-12-04T08:00', { last_seen_date: '2026-12-10' });
  await seedReal(env, 'uB', '2026-12-08T08:00', { last_seen_date: '2026-12-09' });
  await seedReal(env, 'uC', '2026-11-20T08:00', { last_seen_date: '2026-12-10' });
  await seedReal(env, 'uD', '2026-12-10T09:00', { last_seen_date: '2026-12-10' });
  await seedReal(env, 'uE', '2026-11-01T08:00', { last_seen_date: '2026-12-10', status: 'disabled' });

  const created = kst('2026-12-01T09:00');
  const dueCallSince = ev('2026-12-02T07:00', null, 'due_lecture', 'due_call', 'lecture_ready');
  // m1: A1에서 서버가 졸업시킴. m2: A1에서 LLM은 self_correct였지만 서버가 앵무새로 막음(stage2_hint), A2에서 재발.
  await seedMistake(env, 'uA', { mistake_id: m1, status: 'graduated', created_at: created, recent_events: [dueCallSince, ev('2026-12-05T10:20', A1, 'due_call', 'graduated', 'retrieval_stage1_pass')] });
  await seedMistake(env, 'uA', {
    mistake_id: m2,
    status: 'due_call',
    unaided_retry: true,
    created_at: created,
    recent_events: [dueCallSince, ev('2026-12-05T10:20', A1, 'due_call', 'due_call', 'retrieval_stage2_hint'), ev('2026-12-06T00:20', A2, 'due_call', 'due_call', 'review_repeat')],
  });
  // m3: A1에서 not_elicited. m4: A2(자정 걸친 통화)에서 실패.
  await seedMistake(env, 'uA', { mistake_id: m3, status: 'due_call', created_at: created, recent_events: [dueCallSince] });
  await seedMistake(env, 'uA', { mistake_id: m4, status: 'due_lecture', created_at: created, recent_events: [dueCallSince, ev('2026-12-06T00:20', A2, 'due_call', 'due_lecture', 'retrieval_fail')] });
  // m5: 줄곧 due_lecture(재발률 모수 아님). A3(비정상)의 self_correct 원시값은 교정률에 안 들어간다.
  await seedMistake(env, 'uA', { mistake_id: m5, status: 'due_lecture', created_at: created, recent_events: [ev('2026-12-01T09:00', null, null, 'due_lecture', 'review_new'), ev('2026-12-05T10:20', A1, 'due_lecture', 'due_lecture', 'review_repeat')] });
  // m6: 기간 전 졸업, 비정상 통화 A3에서 재발로 기록됨 → 모수에는 들지만 분자에는 안 든다.
  await seedMistake(env, 'uA', {
    mistake_id: m6,
    status: 'due_lecture',
    created_at: kst('2026-11-20T09:00'),
    recent_events: [ev('2026-11-25T10:00', null, 'due_call', 'graduated', 'retrieval_stage1_pass'), ev('2026-12-07T10:30', A3, 'graduated', 'due_lecture', 'review_repeat')],
  });
  // C: mc1은 2단계 힌트 뒤 맞힘, mc2는 기간 전 내림, mc3은 졸업했다가 정상 통화 C2에서 재발.
  await seedMistake(env, 'uC', { mistake_id: mc1, status: 'due_call', unaided_retry: true, created_at: kst('2026-11-21T09:00'), recent_events: [ev('2026-11-25T07:00', null, 'due_lecture', 'due_call', 'lecture_ready'), ev('2026-12-09T10:20', C2, 'due_call', 'due_call', 'retrieval_stage2_hint')] });
  await seedMistake(env, 'uC', { mistake_id: mc2, status: 'dismissed', created_at: kst('2026-11-21T09:00'), recent_events: [ev('2026-11-28T07:00', null, 'due_call', 'dismissed', 'user_dismiss')] });
  await seedMistake(env, 'uC', { mistake_id: mc3, status: 'due_lecture', created_at: kst('2026-11-21T09:00'), recent_events: [ev('2026-11-28T07:00', null, 'due_call', 'graduated', 'retrieval_stage1_pass'), ev('2026-12-09T10:20', C2, 'graduated', 'due_lecture', 'review_repeat')] });
  await createValidated(env.store, AskedPhraseSchema, askedPhraseDocPath('uA', askedId), {
    id: askedId,
    korean_text: '체크인을 영어로 뭐라고 해요',
    english_phrase: 'check in',
    call_id: A1,
    created_at: kst('2026-12-05T10:20'),
  });

  // A1: 정상 300초. 실수 문서가 아닌 물어본 표현 id는 분모에서 빠진다.
  await seedEnded(env, 'uA', A1, '2026-12-05T10:00', {
    duration_sec: 300,
    live_cost_usd: 0.2,
    cost_usd: 0.3,
    retrieval_results: [rr(m1, 'self_correct'), rr(m2, 'self_correct'), rr(m3, 'not_elicited'), rr(askedId, 'hinted_correct', 2)],
  });
  // A2: 12-05 23:55 시작, 자정을 넘겨 600초. 시작한 날(12-05)에 센다.
  await seedEnded(env, 'uA', A2, '2026-12-05T23:55', { duration_sec: 600, live_cost_usd: 0.4, cost_usd: 0.5, retrieval_results: [rr(m4, 'failed', 2)] });
  // A3: 끊긴 통화 400초(비정상). A4: 120초(3분 미만, 비정상).
  await seedEnded(env, 'uA', A3, '2026-12-07T10:00', {
    status: 'reviewed',
    end_reason: 'network_drop',
    duration_sec: 400,
    qualified: false,
    live_cost_usd: 0.15,
    cost_usd: 0.2,
    retrieval_results: [rr(m5, 'self_correct')],
  });
  await seedEnded(env, 'uA', A4, '2026-12-08T10:00', { duration_sec: 120, qualified: false, live_cost_usd: 0.05, cost_usd: 0.05 });
  // B1: 가입 당일 통화(재방문 아님).
  await seedEnded(env, 'uB', B1, '2026-12-08T09:00', { duration_sec: 200, live_cost_usd: 0.2, cost_usd: 0.25 });
  // C1: 기간 시작 전날 23:50에 시작해 자정을 넘김 → 기간 밖(12-03).
  await seedEnded(env, 'uC', C1, '2026-12-03T23:50', { duration_sec: 1200, live_cost_usd: 0.9, cost_usd: 1.0, retrieval_results: [rr(mc1, 'self_correct')] });
  await seedEnded(env, 'uC', C2, '2026-12-09T10:00', { duration_sec: 360, live_cost_usd: 0.3, cost_usd: 0.4, retrieval_results: [rr(mc1, 'hinted_correct', 2)] });
  // C3: 연결 실패(걸린 통화 아님, 원가 0).
  await seedEnded(env, 'uC', C3, '2026-12-09T11:00', { status: 'failed', end_reason: 'engine_error', duration_sec: null, qualified: null, live_cost_usd: 0, cost_usd: null });

  await seedJob(env, 'uA', '2026-12-06', 0.1);
  await seedJob(env, 'uC', '2026-12-09', 0.2);
  await seedJob(env, 'uC', '2026-12-03', 5); // 기간 밖
  await seedCoach(env, 'uA', '2026-12-06', 0.05, 'real');
  await seedCoach(env, 'uC', '2026-12-09', 0.15, 'real');
  await seedCoach(env, 'uC', '2026-12-03', 7, 'real'); // 기간 밖

  await seedTestAccountNoise(env);
}

/** test 계정 기록: 모든 지표를 크게 흔들 값이지만 0건 반영되어야 한다. 관리자 계정도 test다. */
async function seedTestAccountNoise(env: TestEnv): Promise<void> {
  await env.seedAccount({ uid: 'uAdmin', kind: 'test', email: ADMIN, created_at: kst('2026-12-05T08:00'), last_seen_date: '2026-12-10' });
  await env.seedAccount({ uid: 'uT', kind: 'test', created_at: kst('2026-12-04T08:00'), last_seen_date: '2026-12-10' });
  const tm = newUlid(env.clock);
  const tc = newUlid(env.clock);
  const tc2 = newUlid(env.clock);
  await seedMistake(env, 'uT', { mistake_id: tm, status: 'graduated', created_at: kst('2026-12-01T09:00'), recent_events: [ev('2026-12-05T10:20', tc, 'due_call', 'graduated', 'retrieval_stage1_pass')] });
  await seedCall(env, 'uT', { call_id: tc, account_kind: 'test', status: 'reviewed', started_at: kst('2026-12-05T10:00'), duration_sec: 900, qualified: true, cost_usd: 50, live_cost_usd: 40, retrieval_results: [rr(tm, 'self_correct')] });
  await seedCall(env, 'uT', { call_id: tc2, account_kind: 'test', status: 'reviewed', started_at: kst('2026-12-05T12:00'), duration_sec: 30, qualified: false, cost_usd: 5, live_cost_usd: 5 });
  await seedJob(env, 'uT', '2026-12-06', 9);
  await seedCoach(env, 'uT', '2026-12-06', 3, 'test');
}

type Rows = Record<MetricName, MetricsResponse['rows'][number]>;
const byName = (response: MetricsResponse): Rows =>
  Object.fromEntries(response.rows.map((row) => [row.metric, row])) as Rows;

async function adminGet(env: TestEnv, query = ''): Promise<Response> {
  const client = await env.authedRequest('uAdmin', { email: ADMIN });
  adminClients.push(client);
  return client.get(`/api/metrics${query}`);
}

describe('8 metrics from source documents (acceptance 1, 2)', () => {
  it('computes every row from fixed data, with test-account records reflected 0 times', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await seedWorld(env);
    const response = await adminGet(env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as MetricsResponse;
    expect(body.from).toBe('2026-12-04');
    expect(body.to).toBe('2026-12-10');
    expect(body.rows.map((row) => row.metric)).toEqual([...METRIC_NAMES]);
    const rows = byName(body);

    // 교정률: 분모 m1·m2(A1), m4(A2), mc1(C2) = 4. not_elicited(m3)·물어본 표현·비정상 A3·기간 밖 C1 제외. 분자는 서버 졸업 m1뿐.
    expect(rows.correction_rate_stage1).toEqual({ metric: 'correction_rate_stage1', value: 0.25, numerator: 1, denominator: 4 });
    // 재발률(12-04~12-10): 모수 m1·m2·m3·m4·m6·mc1·mc3 = 7, 정상 통화 재발 m2·mc3 = 2. m6은 비정상 통화 재발이라 분자에서 빠진다.
    expect(rows.same_mistake_recurrence_rate).toMatchObject({ numerator: 2, denominator: 7 });
    expect(rows.same_mistake_recurrence_rate.value).toBeCloseTo(2 / 7, 10);
    // D1·D7: 코호트 A·B(D는 오늘 가입이라 창이 아직 없다). A는 다음 날 통화, B는 가입 당일만 통화.
    expect(rows.d1_retention).toEqual({ metric: 'd1_retention', value: 0.5, numerator: 1, denominator: 2 });
    expect(rows.d7_retention).toEqual({ metric: 'd7_retention', value: 0.5, numerator: 1, denominator: 2 });
    // 접속률: 활성 real A·B·C·D 가운데 오늘 접속 A·C·D. disabled E와 test 계정은 빠진다.
    expect(rows.access_rate).toEqual({ metric: 'access_rate', value: 0.75, numerator: 3, denominator: 4 });
    // 평균 통화 시간: 정상 A1 300 + A2 600 + B1 200 + C2 360 = 1460 / 4, 비정상 A3 400 + A4 120 = 520 / 2.
    expect(rows.avg_call_sec_qualified).toEqual({ metric: 'avg_call_sec_qualified', value: 365, numerator: 1460, denominator: 4 });
    expect(rows.avg_call_sec_unqualified).toEqual({ metric: 'avg_call_sec_unqualified', value: 260, numerator: 520, denominator: 2 });
    // 1인 일 평균 비용: 통화 1.70 + 강의 0.30 + 코치 0.20 = 2.20 / 사용자·일 A7 + B3 + C7 + D1 = 18.
    expect(rows.daily_cost_per_user_usd.numerator).toBeCloseTo(2.2, 10);
    expect(rows.daily_cost_per_user_usd.denominator).toBe(18);
    expect(rows.daily_cost_per_user_usd.value).toBeCloseTo(2.2 / 18, 10);
    // 주간 통화 수: 정상 4건 / 통화를 건 사용자 A·B·C = 3.
    expect(rows.weekly_calls_per_active_user).toMatchObject({ numerator: 4, denominator: 3 });
    // 분당 원가: (통화 1.70 + 강의 0.30) / 정상 통화 1460초 = 24.333분.
    expect(rows.cost_per_qualified_minute_usd.numerator).toBeCloseTo(2.0, 10);
    expect(rows.cost_per_qualified_minute_usd.denominator).toBeCloseTo(1460 / 60, 10);
    expect(rows.cost_per_qualified_minute_usd.value).toBeCloseTo(2.0 / (1460 / 60), 10);
  });

  it('coach cost is part of the per-user daily cost (and only that row)', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await seedWorld(env);
    const before = byName((await (await adminGet(env)).json()) as MetricsResponse);
    await seedCoach(env, 'uB', '2026-12-09', 1.8, 'real');
    const after = byName((await (await adminGet(env)).json()) as MetricsResponse);
    expect(after.daily_cost_per_user_usd.numerator - before.daily_cost_per_user_usd.numerator).toBeCloseTo(1.8, 10);
    expect(after.cost_per_qualified_minute_usd.numerator).toBeCloseTo(before.cost_per_qualified_minute_usd.numerator, 10);
  });

  it('test-account-only data gives zero denominators and null values (never divides by 0)', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await seedTestAccountNoise(env);
    const body = (await (await adminGet(env)).json()) as MetricsResponse;
    expect(body.rows).toHaveLength(METRIC_NAMES.length);
    for (const row of body.rows) {
      expect(row, row.metric).toMatchObject({ value: null, denominator: 0 });
    }
  });

  it('a narrower period moves the midnight-crossing call with its start date', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await seedWorld(env);
    // 12-06만: A2는 12-05 23:55에 시작했으므로 12-06에 0초도 들어가지 않는다.
    const only06 = byName((await (await adminGet(env, '?from=2026-12-06&to=2026-12-06')).json()) as MetricsResponse);
    expect(only06.avg_call_sec_qualified).toMatchObject({ numerator: 0, denominator: 0, value: null });
    const only05 = byName((await (await adminGet(env, '?from=2026-12-05&to=2026-12-05')).json()) as MetricsResponse);
    expect(only05.avg_call_sec_qualified).toMatchObject({ numerator: 900, denominator: 2, value: 450 });
    // 12-03(C1 시작일)을 넣으면 C1이 들어온다.
    const only03 = byName((await (await adminGet(env, '?from=2026-12-03&to=2026-12-03')).json()) as MetricsResponse);
    expect(only03.avg_call_sec_qualified).toMatchObject({ numerator: 1200, denominator: 1 });
  });
});

describe('correction rate counts server graduations only (S3-2 defect)', () => {
  async function graduationScenario(parroted: boolean): Promise<{ env: TestEnv; callId: string; mistakeId: string }> {
    const env = makeEnv({ metricsAdminEmails: [ADMIN], now: '2026-12-10T01:00:00.000Z' });
    await env.seedAccount({ uid: 'uAdmin', kind: 'test', email: ADMIN });
    const account = await seedCallReadyAccount(env, { kind: 'real' });
    const target = await seedMistake(env, account.uid, { natural_phrase: 'I would like to check in', user_phrase: 'I want check in' });
    const call = await seedReviewableCall(env, account.uid, { account_kind: 'real', retrieval_targets: [target.mistake_id] });
    const list = parroted
      ? turns(['ai', "You'd like to check in, right?"], ['user', 'I would like to check in'])
      : turns(['ai', 'What can I do for you?'], ['user', 'I would like to check in']);
    await commit(env, account.uid, call.call_id, {
      build: verbatim(list),
      analysis: {
        output: output({ retrieval_results: [{ mistake_id: target.mistake_id, stage: 1, outcome: 'self_correct', evidence: 'I would like to check in' }] }),
        cost_usd: 0,
        knownMistakes: known(target),
      },
    });
    return { env, callId: call.call_id, mistakeId: target.mistake_id };
  }

  it('LLM said self_correct but the server blocked it as a parrot: stored outcome stays self_correct, numerator 0', async () => {
    const { env, callId, mistakeId } = await graduationScenario(true);
    const stored = await readCall(env, (await env.store.list('accounts', { field: 'kind', op: '==', value: 'real' }))[0]!.id, callId);
    expect(stored.qualified).toBe(true);
    expect(stored.retrieval_results).toEqual([expect.objectContaining({ mistake_id: mistakeId, outcome: 'self_correct', stage: 1 })]);
    const mistake = await mistakeOf(env, stored.uid, mistakeId);
    expect(mistake.status).toBe('due_call');
    expect(mistake.recent_events.map((event) => event.trigger)).toEqual(['retrieval_stage2_hint']);
    const rows = byName((await (await adminGet(env)).json()) as MetricsResponse);
    expect(rows.correction_rate_stage1).toEqual({ metric: 'correction_rate_stage1', value: 0, numerator: 0, denominator: 1 });
  });

  it('the same call without the parrot is graduated by the server and counts in the numerator', async () => {
    const { env, mistakeId } = await graduationScenario(false);
    const realUid = (await env.store.list('accounts', { field: 'kind', op: '==', value: 'real' }))[0]!.id;
    expect((await mistakeOf(env, realUid, mistakeId)).status).toBe('graduated');
    const rows = byName((await (await adminGet(env)).json()) as MetricsResponse);
    expect(rows.correction_rate_stage1).toEqual({ metric: 'correction_rate_stage1', value: 1, numerator: 1, denominator: 1 });
  });
});

describe('read-only, no collection-group query, admin only (acceptance 3)', () => {
  it('GET /api/metrics writes 0 documents and the request log shows fs_writes 0', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await seedWorld(env);
    const snapshot = JSON.stringify(env.store.paths().map((p) => [p, env.store.peek(p)]));
    env.store.resetWrites();
    expect((await adminGet(env)).status).toBe(200);
    expect(env.store.writes).toHaveLength(0);
    expect(JSON.stringify(env.store.paths().map((p) => [p, env.store.peek(p)]))).toBe(snapshot);
    const log = env.requestLogs().find((line) => line.path === '/api/metrics');
    expect(log).toMatchObject({ method: 'GET', status: '200', fs_writes: 0 });
    expect(log?.fs_reads as number).toBeGreaterThan(0);
  });

  it('every query is on one direct collection (accounts, per-account calls/mistakes, lecture_jobs, usage_daily)', async () => {
    const env = makeEnv();
    await seedWorld(env);
    const seen: Array<{ path: string; filter?: ListFilter }> = [];
    const spy: Db = {
      get: (p) => env.store.get(p),
      list: (p, filter) => {
        seen.push(filter === undefined ? { path: p } : { path: p, filter });
        return env.store.list(p, filter);
      },
      countWhere: () => Promise.reject(new Error('unexpected countWhere')),
      create: () => Promise.reject(new Error('unexpected write')),
      set: () => Promise.reject(new Error('unexpected write')),
      update: () => Promise.reject(new Error('unexpected write')),
      delete: () => Promise.reject(new Error('unexpected write')),
      runTransaction: () => Promise.reject(new Error('unexpected transaction')),
    };
    await getMetrics(spy, env.clock, {});
    const allowed = /^(accounts|lecture_jobs|usage_daily|accounts\/u[A-E]\/(calls|mistakes))$/;
    expect(seen.length).toBeGreaterThan(0);
    for (const query of seen) {
      expect(query.path, query.path).toMatch(allowed);
      expect(query.path.split('/').length % 2, query.path).toBe(1);
    }
    // test 계정의 하위 컬렉션은 아예 읽지 않는다.
    expect(seen.some((query) => query.path.includes('uT') || query.path.includes('uAdmin'))).toBe(false);
    // 정적 확인: 지표 모듈·API 소스에 컬렉션 그룹 질의 이름이 없다.
    const groupTerm = ['collection', 'Group'].join('');
    const dir = path.join(REPO_ROOT, 'server', 'modules', 'metrics');
    const sources = [...readdirSync(dir).map((file) => path.join(dir, file)), path.join(REPO_ROOT, 'server', 'api', 'metrics.ts')];
    expect(sources.length).toBeGreaterThan(1);
    for (const file of sources) expect(readFileSync(file, 'utf8').includes(groupTerm), file).toBe(false);
  });

  it('403 when ONCALL_V2_METRICS_ADMIN_EMAILS is unset, even for the would-be admin', async () => {
    const env = makeEnv();
    await env.seedAccount({ uid: 'uAdmin', kind: 'test', email: ADMIN });
    const response = await adminGet(env);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'NOT_INVITED' });
  });

  it('403 when the session email is not on the list; 200 for a listed email in any case; 401 without a session', async () => {
    const env = makeEnv({ metricsAdminEmails: parseMetricsAdminEmails({ ONCALL_V2_METRICS_ADMIN_EMAILS: ' Admin@Example.test , other@example.test' }) });
    await env.seedAccount({ uid: 'uAdmin', kind: 'test', email: ADMIN });
    const someone = await env.seedAccount({ uid: 'uSomeone', kind: 'real' });
    const other = await clientFor(env, someone.uid);
    expect((await other.get('/api/metrics')).status).toBe(403);
    const admin = await env.authedRequest('uAdmin', { email: 'ADMIN@example.test' });
    expect((await admin.get('/api/metrics')).status).toBe(200);
    await admin.close();
    const anonymous = await env.anonymousRequest();
    expect((await anonymous.get('/api/metrics')).status).toBe(401);
    await anonymous.close();
  });

  it('400 for a malformed or inverted period', async () => {
    const env = makeEnv({ metricsAdminEmails: [ADMIN] });
    await env.seedAccount({ uid: 'uAdmin', kind: 'test', email: ADMIN });
    expect((await adminGet(env, '?from=2026-13-01')).status).toBe(400);
    expect((await adminGet(env, '?from=2026-12-10&to=2026-12-01')).status).toBe(400);
    expect((await adminGet(env, '?from=2026-01-01&to=2026-12-10')).status).toBe(400);
    expect((await adminGet(env, '?bogus=1')).status).toBe(400);
  });

  it('the admin env var is optional: not in any startup fail-closed list; empty or missing parses to []', () => {
    expect(REQUIRED_SECRETS_S0_1 as readonly string[]).not.toContain('ONCALL_V2_METRICS_ADMIN_EMAILS');
    expect(REQUIRED_SECRETS_V2_STARTUP as readonly string[]).not.toContain('ONCALL_V2_METRICS_ADMIN_EMAILS');
    const env = { FIREBASE_SERVICE_ACCOUNT_JSON: '{}', ONCALL_V2_INTERNAL_SECRET: 's', ONCALL_V2_DRIVE_CLIENT_ID: 'a', ONCALL_V2_DRIVE_CLIENT_SECRET: 'b', ONCALL_V2_DRIVE_REFRESH_TOKEN: 'c', ONCALL_V2_VAPID_PUBLIC_KEY: 'd', ONCALL_V2_VAPID_PRIVATE_KEY: 'e', ONCALL_V2_VAPID_SUBJECT: 'f' };
    expect(checkRequiredSecrets(env, REQUIRED_SECRETS_V2_STARTUP)).toEqual([]);
    expect(parseMetricsAdminEmails({})).toEqual([]);
    expect(parseMetricsAdminEmails({ ONCALL_V2_METRICS_ADMIN_EMAILS: ' , ' })).toEqual([]);
    expect(isMetricsAdmin([], ADMIN)).toBe(false);
    expect(isMetricsAdmin(undefined, ADMIN)).toBe(false);
  });
});
