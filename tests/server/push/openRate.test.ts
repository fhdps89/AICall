import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { kstAt } from '../../../server/lib/kstDate.js';
import { lectureDocPath } from '../../../server/modules/lecture/paths.js';
import { computeOpenRate } from '../../../server/modules/metrics/openRate.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { closeAll, clientFor } from '../../helpers/endFixtures.js';
import { setKst } from '../../helpers/lectureFixtures.js';
import { PUSH_DATE, lectureOf, postDeliveriesRun, seedPushLecture, seedSubscription } from '../../helpers/pushFixtures.js';

const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  for (const env of envs.splice(0)) env.dispose();
});

function makeEnv(hhmm = '06:50'): TestEnv {
  const env = createTestEnv({ now: kstAt(PUSH_DATE, hhmm) });
  envs.push(env);
  return env;
}

const ts = (date: string, hhmm: string, plusSec = 0): Timestamp => Timestamp.fromDate(new Date(kstAt(date, hhmm).getTime() + plusSec * 1000));
const NEXT_DAY = '2026-12-05';

async function seedRow(env: TestEnv, uid: string, fields: { delivered?: Timestamp | null; opened?: Timestamp | null; kind?: 'real' | 'test' }): Promise<void> {
  await seedPushLecture(env, uid, { kind: fields.kind ?? 'real' });
  await env.store.update(lectureDocPath(uid, PUSH_DATE), {
    delivered_at: fields.delivered ?? null,
    delivered_channel: fields.delivered ? 'web_push' : null,
    opened_at: fields.opened ?? null,
  });
}

describe('S5-1 공식 열람률 (수용 4)', () => {
  it('발송 전에 강의 페이지를 먼저 열어도 opened_at이 남고, 그 뒤 발송 성공이면 분자에 든다', async () => {
    const env = makeEnv('06:50');
    await seedPushLecture(env, 'u1', { kind: 'real' });
    await seedSubscription(env, 'u1', 1);
    const client = await clientFor(env, 'u1');
    expect((await client.post(`/api/lectures/${PUSH_DATE}/open`, {})).status).toBe(204);
    expect((lectureOf(env, 'u1').opened_at as Timestamp).toDate()).toEqual(kstAt(PUSH_DATE, '06:50'));
    setKst(env, PUSH_DATE, '07:00');
    expect((await postDeliveriesRun(env)).json.sent).toBe(1);
    // 발송은 열람 기록을 건드리지 않는다.
    expect((lectureOf(env, 'u1').opened_at as Timestamp).toDate()).toEqual(kstAt(PUSH_DATE, '06:50'));
    expect(await computeOpenRate(env.store, PUSH_DATE)).toEqual({ date: PUSH_DATE, numerator: 1, denominator: 1, rate_pct: 100, unsent_open_count: 0 });
  });

  it('분자는 발송 성공자 중 그날 연 수만, 발송 성공 없이 연 사람은 unsent_open_count에만 든다', async () => {
    const env = makeEnv();
    await seedRow(env, 'sent-opened', { delivered: ts(PUSH_DATE, '07:00'), opened: ts(PUSH_DATE, '08:00') });
    await seedRow(env, 'sent-unopened', { delivered: ts(PUSH_DATE, '07:00') });
    await seedRow(env, 'unsent-opened', { opened: ts(PUSH_DATE, '09:00') });
    await seedRow(env, 'unsent-unopened', {});
    const result = await computeOpenRate(env.store, PUSH_DATE);
    expect(result).toEqual({ date: PUSH_DATE, numerator: 1, denominator: 2, rate_pct: 50, unsent_open_count: 1 });
  });

  it('그날 23:59:59 열람은 넣고 다음 날 00:00:00 열람은 뺀다', async () => {
    const env = makeEnv();
    await seedRow(env, 'late', { delivered: ts(PUSH_DATE, '07:00'), opened: ts(PUSH_DATE, '23:59', 59) });
    await seedRow(env, 'next-day', { delivered: ts(PUSH_DATE, '07:00'), opened: ts(NEXT_DAY, '00:00') });
    await seedRow(env, 'unsent-next-day', { opened: ts(NEXT_DAY, '00:00') });
    const result = await computeOpenRate(env.store, PUSH_DATE);
    expect(result).toMatchObject({ numerator: 1, denominator: 2, rate_pct: 50, unsent_open_count: 0 });
  });

  it('real 계정만 세고, 열람률은 0~100%이며 발송 성공이 없으면 null(0으로 나누지 않음)', async () => {
    const env = makeEnv();
    await seedRow(env, 'tester', { delivered: ts(PUSH_DATE, '07:00'), opened: ts(PUSH_DATE, '07:30'), kind: 'test' });
    expect(await computeOpenRate(env.store, PUSH_DATE)).toEqual({ date: PUSH_DATE, numerator: 0, denominator: 0, rate_pct: null, unsent_open_count: 0 });
    for (let index = 0; index < 5; index += 1) {
      await seedRow(env, `r${index}`, { delivered: ts(PUSH_DATE, '07:00'), opened: index < 3 ? ts(PUSH_DATE, '10:00') : null });
    }
    await seedRow(env, 'unsent', { opened: ts(PUSH_DATE, '10:00') });
    const result = await computeOpenRate(env.store, PUSH_DATE);
    expect(result).toMatchObject({ numerator: 3, denominator: 5, rate_pct: 60, unsent_open_count: 1 });
    expect(result.rate_pct as number).toBeGreaterThanOrEqual(0);
    expect(result.rate_pct as number).toBeLessThanOrEqual(100);
    expect(result.numerator).toBeLessThanOrEqual(result.denominator);
  });

  it('읽기만 한다(쓰기 0)', async () => {
    const env = makeEnv();
    await seedRow(env, 'r1', { delivered: ts(PUSH_DATE, '07:00'), opened: ts(PUSH_DATE, '08:00') });
    const before = env.store.writes.length;
    await computeOpenRate(env.store, PUSH_DATE);
    expect(env.store.writes.length).toBe(before);
  });
});
