import { afterEach, describe, expect, it } from 'vitest';
import { hashInstruction } from '../../../server/modules/call/instructionBuilder.js';
import { createTestEnv, type AuthedRequest } from '../../helpers/createTestEnv.js';
import { readCall, seedCallReadyAccount } from '../../helpers/callFixtures.js';

const open: AuthedRequest[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

describe('POST /api/calls (API-10) records the instruction receipt (S2-1 leftover)', () => {
  it('writes instruction_hash (sha256 of the text sent to countTokens) and instruction_tokens (Llm.countTokens result)', async () => {
    const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
    env.llm.setCountTokens(() => 4321);
    const account = await seedCallReadyAccount(env);
    const client = await env.authedRequest(account.uid);
    open.push(client);
    const response = await client.post('/api/calls', {});
    expect(response.status).toBe(201);
    const { call_id: callId } = (await response.json()) as { call_id: string };

    const call = await readCall(env, account.uid, callId);
    expect(call.instruction_tokens).toBe(4321);
    expect(call.instruction_hash).toMatch(/^[0-9a-f]{64}$/);
    const sent = env.llm.countTokensCalls.at(-1);
    expect(sent?.role).toBe('live');
    expect(call.instruction_hash).toBe(hashInstruction(sent?.text ?? ''));
    expect(call).toMatchObject({ status: 'created', engine_name: 'mock-live', account_kind: account.kind });
  });

  it('is not written from the placeholder: a different token count yields a different recorded value', async () => {
    const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
    const account = await seedCallReadyAccount(env);
    const client = await env.authedRequest(account.uid);
    open.push(client);
    env.llm.setCountTokens(() => 111);
    const a = (await (await client.post('/api/calls', {})).json()) as { call_id: string };
    // 같은 계정은 동시 통화가 없으므로 두 번째 발급도 가능하다(created만 쌓인다).
    env.llm.setCountTokens(() => 222);
    const b = (await (await client.post('/api/calls', {})).json()) as { call_id: string };
    expect((await readCall(env, account.uid, a.call_id)).instruction_tokens).toBe(111);
    expect((await readCall(env, account.uid, b.call_id)).instruction_tokens).toBe(222);
  });

  it('the receipt survives init when the instruction is unchanged (hash and tokens stay the same)', async () => {
    const env = createTestEnv({ now: '2026-12-03T01:00:00.000Z' });
    env.llm.setCountTokens(() => 4321);
    const account = await seedCallReadyAccount(env);
    const { call_id: callId } = await env.calls.createCall(env.store, account);
    const before = await readCall(env, account.uid, callId);
    const runtime = await env.calls.startCall(account.uid, callId, { sendJson: () => undefined, sendAudio: () => undefined, close: () => undefined });
    await runtime.settled();
    const after = await readCall(env, account.uid, callId);
    expect(after.status).toBe('live');
    expect(after.instruction_hash).toBe(before.instruction_hash);
    expect(after.instruction_tokens).toBe(4321);
  });
});
