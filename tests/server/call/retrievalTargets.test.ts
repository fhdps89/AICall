import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { selectRetrievalTargets, loadRetrievalTargets } from '../../../server/modules/call/retrievalTargets.js';
import { createTestEnv } from '../../helpers/createTestEnv.js';
import { readCall, seedCallReadyAccount, seedLecture, seedMistake } from '../../helpers/callFixtures.js';
import type { Mistake } from '../../../shared/types/entities.js';

const NOW = '2026-12-03T01:00:00.000Z'; // KST 10:00
const ts = (iso: string): Timestamp => Timestamp.fromDate(new Date(iso));

describe('acceptance 6: retrieval target selection', () => {
  async function setup() {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    return { env, uid: account.uid, start: env.clock.now() };
  }

  it('excludes mistakes whose lecture was not yet delivered or opened before the call start', async () => {
    const { env, uid, start } = await setup();
    await seedLecture(env, uid, '2026-12-01', { delivered_at: new Date('2026-12-01T22:00:00Z') });
    await seedLecture(env, uid, '2026-12-02', { delivered_at: null, opened_at: null });
    await seedLecture(env, uid, '2026-12-03', { delivered_at: new Date('2026-12-03T01:00:01Z') }); // 통화 시작 1초 뒤
    const delivered = await seedMistake(env, uid, { last_lecture_date: '2026-12-01' });
    await seedMistake(env, uid, { last_lecture_date: '2026-12-02' });
    await seedMistake(env, uid, { last_lecture_date: '2026-12-03' });
    await seedMistake(env, uid, { last_lecture_date: '2026-11-30' }); // 강의 문서 없음
    const targets = await loadRetrievalTargets(env.store, uid, start);
    expect(targets.map((m) => m.mistake_id)).toEqual([delivered.mistake_id]);
  });

  it('a lecture opened (not delivered) before the start counts; delivered_at exactly at the start does not', async () => {
    const { env, uid, start } = await setup();
    await seedLecture(env, uid, '2026-12-01', { opened_at: new Date('2026-12-02T00:00:00Z') });
    await seedLecture(env, uid, '2026-12-02', { delivered_at: start });
    const opened = await seedMistake(env, uid, { last_lecture_date: '2026-12-01' });
    await seedMistake(env, uid, { last_lecture_date: '2026-12-02' });
    const targets = await loadRetrievalTargets(env.store, uid, start);
    expect(targets.map((m) => m.mistake_id)).toEqual([opened.mistake_id]);
  });

  it('only due_call mistakes are candidates', async () => {
    const { env, uid, start } = await setup();
    await seedLecture(env, uid, '2026-12-01', { delivered_at: new Date('2026-12-01T22:00:00Z') });
    await seedMistake(env, uid, { last_lecture_date: '2026-12-01', status: 'due_lecture' });
    const due = await seedMistake(env, uid, { last_lecture_date: '2026-12-01' });
    expect((await loadRetrievalTargets(env.store, uid, start)).map((m) => m.mistake_id)).toEqual([due.mistake_id]);
  });

  it('unaided_retry first, then the oldest last_tested_at (never tested first), at most 3', async () => {
    const { env, uid, start } = await setup();
    await seedLecture(env, uid, '2026-12-01', { delivered_at: new Date('2026-12-01T22:00:00Z') });
    const base = { last_lecture_date: '2026-12-01' as const };
    const oldTest = await seedMistake(env, uid, { ...base, last_tested_at: ts('2026-11-20T00:00:00Z') });
    const newTest = await seedMistake(env, uid, { ...base, last_tested_at: ts('2026-12-02T00:00:00Z') });
    const untested = await seedMistake(env, uid, { ...base, last_tested_at: null });
    const retry = await seedMistake(env, uid, { ...base, unaided_retry: true, last_tested_at: ts('2026-12-02T12:00:00Z') });
    await seedMistake(env, uid, { ...base, last_tested_at: ts('2026-12-02T12:00:00Z') });
    const targets = await loadRetrievalTargets(env.store, uid, start);
    expect(targets.map((m) => m.mistake_id)).toEqual([retry.mistake_id, untested.mistake_id, oldTest.mistake_id]);
    expect(targets).toHaveLength(3);
    expect(targets.map((m) => m.mistake_id)).not.toContain(newTest.mistake_id);
  });

  it('with 0 candidates the result is empty and a call still starts with retrieval_targets []', async () => {
    const { env, uid, start } = await setup();
    expect(await loadRetrievalTargets(env.store, uid, start)).toEqual([]);
    const { call_id: callId } = await env.calls.createCall(env.store, (await env.store.get(`accounts/${uid}`)) as never);
    expect((await readCall(env, uid, callId)).retrieval_targets).toEqual([]);
  });

  it('selection does not change any Mistake (status stays due_call, nothing written)', async () => {
    const { env, uid, start } = await setup();
    await seedLecture(env, uid, '2026-12-01', { delivered_at: new Date('2026-12-01T22:00:00Z') });
    const mistake = await seedMistake(env, uid, { last_lecture_date: '2026-12-01' });
    const before = JSON.stringify(env.store.peek(`accounts/${uid}/mistakes/${mistake.mistake_id}`));
    env.store.resetWrites();
    await loadRetrievalTargets(env.store, uid, start);
    expect(env.store.writes).toHaveLength(0);
    expect(JSON.stringify(env.store.peek(`accounts/${uid}/mistakes/${mistake.mistake_id}`))).toBe(before);
  });

  it('pure function: max is honoured and a missing lecture excludes the mistake', () => {
    const lecture = { delivered_at: ts('2026-12-01T00:00:00Z'), opened_at: null };
    const make = (id: string): Mistake =>
      ({ mistake_id: id, status: 'due_call', natural_phrase: 'I would like a room', unaided_retry: false, last_tested_at: null, created_at: ts('2026-12-01T00:00:00Z') }) as unknown as Mistake;
    const start = new Date(NOW);
    expect(selectRetrievalTargets([make('a'), make('b'), make('c')].map((mistake) => ({ mistake, lecture })), start, 2)).toHaveLength(2);
    expect(selectRetrievalTargets([{ mistake: make('a'), lecture: null }], start)).toEqual([]);
  });
});
