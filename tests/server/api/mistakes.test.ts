import { Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import { createValidated } from '../../../server/lib/firestore.js';
import { AskedPhraseSchema } from '../../../server/lib/schema/index.js';
import { newUlid } from '../../../server/lib/ulid.js';
import { askedPhraseDocPath } from '../../../server/modules/review/paths.js';
import type { AskedPhrasesResponse, MistakeResponse, MistakesExport, MistakesResponse } from '../../../shared/types/api.js';
import { seedCallReadyAccount, seedMistake } from '../../helpers/callFixtures.js';
import { createTestEnv, type TestEnv } from '../../helpers/createTestEnv.js';
import { clientFor, closeAll } from '../../helpers/endFixtures.js';
import { mistakeOf } from '../../helpers/reviewFixtures.js';

const envs: TestEnv[] = [];
afterEach(async () => {
  await closeAll();
  envs.splice(0).forEach((env) => env.dispose());
});
const makeEnv = (): TestEnv => {
  const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
  envs.push(env);
  return env;
};

const snapshot = (env: TestEnv): string => JSON.stringify(env.store.paths().map((path) => [path, env.store.peek(path)]));

describe('API-16/19/20 reads (0 writes)', () => {
  it('lists my mistakes newest first with a status filter, exports standard JSON, lists asked phrases; nothing is written', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const first = await seedMistake(env, account.uid, { status: 'due_lecture' });
    env.clock.advanceBy(1000);
    const second = await seedMistake(env, account.uid, { status: 'graduated' });
    await seedMistake(env, 'someone-else');
    const id = newUlid(env.clock);
    await createValidated(env.store, AskedPhraseSchema, askedPhraseDocPath(account.uid, id), {
      id,
      korean_text: '환승을 영어로 뭐라고 해요',
      english_phrase: 'transfer',
      call_id: newUlid(env.clock),
      created_at: Timestamp.fromDate(env.clock.now()),
    });
    const before = snapshot(env);
    const client = await clientFor(env, account.uid);

    const all = (await (await client.get('/api/mistakes')).json()) as MistakesResponse;
    expect(all.mistakes.map((m) => m.mistake_id)).toEqual([second.mistake_id, first.mistake_id]);
    expect(JSON.stringify(all)).not.toMatch(/"uid"|recent_events/);
    const due = (await (await client.get('/api/mistakes?status=due_lecture')).json()) as MistakesResponse;
    expect(due.mistakes.map((m) => m.mistake_id)).toEqual([first.mistake_id]);
    expect((await client.get('/api/mistakes?status=bogus')).status).toBe(400);

    const exported = await client.get('/api/mistakes/export');
    expect(exported.status).toBe(200);
    const body = (await exported.json()) as MistakesExport;
    expect(body.format).toBe('onecall.mistakes.v1');
    expect(body.mistakes).toHaveLength(2);
    expect(Array.isArray(body.mistakes[0]?.recent_events)).toBe(true);

    const asked = (await (await client.get('/api/asked-phrases')).json()) as AskedPhrasesResponse;
    expect(asked.asked_phrases).toEqual([expect.objectContaining({ id, english_phrase: 'transfer' })]);
    expect(snapshot(env)).toBe(before);
  });

  it('requires a session', async () => {
    const env = makeEnv();
    const client = await env.anonymousRequest();
    expect((await client.get('/api/mistakes')).status).toBe(401);
    await client.close();
  });
});

describe('API-17 edit', () => {
  it('edits natural_phrase and reason_ko only, records a user_edit event, and writes once', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const mistake = await seedMistake(env, account.uid);
    const client = await clientFor(env, account.uid);
    env.store.resetWrites();
    const response = await client.patch(`/api/mistakes/${mistake.mistake_id}`, { natural_phrase: '  I would like to check in  ', reason_ko: '공손한 요청' });
    expect(response.status).toBe(200);
    const json = (await response.json()) as MistakeResponse;
    expect(json.mistake).toMatchObject({ natural_phrase: 'I would like to check in', reason_ko: '공손한 요청', status: 'due_call' });
    expect(env.store.writes.filter((w) => w.path.includes('/mistakes/'))).toHaveLength(1);
    const stored = await mistakeOf(env, account.uid, mistake.mistake_id);
    expect(stored.recent_events.at(-1)).toMatchObject({ trigger: 'user_edit', from: 'due_call', to: 'due_call', call_id: null });
    expect(stored.user_phrase).toBe(mistake.user_phrase);
  });

  it('400 for empty, unknown or forbidden fields; 404 for someone else\'s mistake or a bad id; CSRF required', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const other = await seedCallReadyAccount(env);
    const mine = await seedMistake(env, account.uid);
    const theirs = await seedMistake(env, other.uid);
    const client = await clientFor(env, account.uid);
    expect((await client.patch(`/api/mistakes/${mine.mistake_id}`, {})).status).toBe(400);
    expect((await client.patch(`/api/mistakes/${mine.mistake_id}`, { natural_phrase: '   ' })).status).toBe(400);
    expect((await client.patch(`/api/mistakes/${mine.mistake_id}`, { status: 'graduated' })).status).toBe(400);
    expect((await client.patch(`/api/mistakes/${mine.mistake_id}`, { user_phrase: 'x' })).status).toBe(400);
    expect((await client.patch(`/api/mistakes/${theirs.mistake_id}`, { reason_ko: 'x' })).status).toBe(404);
    expect((await client.patch('/api/mistakes/not-a-ulid', { reason_ko: 'x' })).status).toBe(404);
    const noCsrf = await env.authedRequest(account.uid, { csrf: 'missing' });
    expect((await noCsrf.patch(`/api/mistakes/${mine.mistake_id}`, { reason_ko: 'x' })).status).toBe(403);
    await noCsrf.close();
    expect((await mistakeOf(env, other.uid, theirs.mistake_id)).reason_ko).toBe(theirs.reason_ko);
  });
});

describe('API-18 dismiss', () => {
  it('dismisses with 204 and a user_dismiss event; dismissing again is 409; someone else\'s is 404', async () => {
    const env = makeEnv();
    const account = await seedCallReadyAccount(env);
    const other = await seedCallReadyAccount(env);
    const mine = await seedMistake(env, account.uid, { status: 'graduated' });
    const theirs = await seedMistake(env, other.uid);
    const client = await clientFor(env, account.uid);
    expect((await client.post(`/api/mistakes/${mine.mistake_id}/dismiss`, {})).status).toBe(204);
    const stored = await mistakeOf(env, account.uid, mine.mistake_id);
    expect(stored.status).toBe('dismissed');
    expect(stored.recent_events.at(-1)).toMatchObject({ from: 'graduated', to: 'dismissed', trigger: 'user_dismiss' });
    const again = await client.post(`/api/mistakes/${mine.mistake_id}/dismiss`, {});
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe('INVALID_TRANSITION');
    expect((await client.post(`/api/mistakes/${theirs.mistake_id}/dismiss`, {})).status).toBe(404);
    expect((await mistakeOf(env, other.uid, theirs.mistake_id)).status).toBe('due_call');
    expect((await client.post(`/api/mistakes/${theirs.mistake_id}/dismiss`, { x: 1 })).status).toBe(400);
  });
});
