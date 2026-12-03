import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createErrorHandler } from '../../../server/api/errors.js';
import { FixedClock } from '../../../server/adapters/clock.js';
import { InvalidTransitionError } from '../../../server/domain/stateMachines.js';
import { endOutcome, resolveEndTransition, resolveSetupFailure, usageDelta } from '../../../server/modules/call/endMapping.js';
import type { CallStatus, EndReason } from '../../../shared/types/entities.js';
import { createTestEnv } from '../../helpers/createTestEnv.js';
import { readCall, readUsageDoc, seedCallReadyAccount, startLiveCall } from '../../helpers/callFixtures.js';
import { opsAlertCodes } from '../../helpers/mediaFixtures.js';

const NOW = '2026-12-03T01:00:00.000Z';
const TODAY = '2026-12-03';

// §3.2 정본 표.
const TABLE: Array<[EndReason, 'ended' | 'ended_interrupted', boolean]> = [
  ['user_hangup', 'ended', false],
  ['limit_reached', 'ended', false],
  ['network_drop', 'ended_interrupted', false],
  ['server_restart', 'ended_interrupted', true],
  ['engine_error', 'ended_interrupted', true],
  ['instruction_missing', 'ended_interrupted', true],
  ['reconnect_exhausted', 'ended_interrupted', false],
];

describe('end reason → status → refund (§3.2)', () => {
  it.each(TABLE)('%s → %s (refund=%s)', (reason, status, refund) => {
    expect(endOutcome(reason)).toEqual({ status, refund });
    const transition = resolveEndTransition({ from: 'live', reason, engineFatal: false, beforeFirstAudio: false });
    expect(transition).toEqual({ status, charge: true, refund });
    expect(usageDelta(120, transition)).toEqual({ used: 120, refunded: refund ? 120 : 0 });
  });

  it('covers all 7 reasons', () => {
    expect(TABLE.map(([reason]) => reason).sort()).toEqual(
      ['engine_error', 'instruction_missing', 'limit_reached', 'network_drop', 'reconnect_exhausted', 'server_restart', 'user_hangup'].sort(),
    );
  });

  it('live → failed only for a fatal engine error before the first audio frame (no charge)', () => {
    expect(resolveEndTransition({ from: 'live', reason: 'engine_error', engineFatal: true, beforeFirstAudio: true })).toEqual({
      status: 'failed',
      charge: false,
      refund: false,
    });
    // 첫 오디오 뒤의 엔진 오류는 사유 표대로.
    expect(resolveEndTransition({ from: 'live', reason: 'engine_error', engineFatal: true, beforeFirstAudio: false }).status).toBe(
      'ended_interrupted',
    );
    // 엔진 오류가 아니면 첫 오디오 전이라도 failed가 아니다.
    expect(resolveEndTransition({ from: 'live', reason: 'network_drop', engineFatal: false, beforeFirstAudio: true }).status).toBe(
      'ended_interrupted',
    );
    // 엔진 error 이벤트로 들어와도 사유가 engine_error가 아니면 live → failed가 아니다.
    expect(resolveEndTransition({ from: 'live', reason: 'instruction_missing', engineFatal: true, beforeFirstAudio: true }).status).toBe(
      'ended_interrupted',
    );
    expect(resolveEndTransition({ from: 'live', reason: 'reconnect_exhausted', engineFatal: true, beforeFirstAudio: true }).status).toBe(
      'ended_interrupted',
    );
    expect(usageDelta(30, { status: 'failed', charge: false, refund: false })).toEqual({ used: 0, refunded: 0 });
  });

  it('disallowed transitions throw INVALID_TRANSITION (409)', () => {
    const disallowed: CallStatus[] = ['created', 'connecting', 'ended', 'ended_interrupted', 'failed', 'reviewed'];
    for (const from of disallowed) {
      let caught: unknown;
      try {
        resolveEndTransition({ from, reason: 'user_hangup', engineFatal: false, beforeFirstAudio: false });
      } catch (error) {
        caught = error;
      }
      expect(caught, from).toBeInstanceOf(InvalidTransitionError);
      expect((caught as InvalidTransitionError).httpStatus).toBe(409);
      expect((caught as InvalidTransitionError).code).toBe('INVALID_TRANSITION');
    }
    expect(() => resolveSetupFailure('created')).not.toThrow();
    expect(() => resolveSetupFailure('connecting')).not.toThrow();
    expect(() => resolveSetupFailure('live')).toThrow(InvalidTransitionError);
    expect(() => resolveSetupFailure('ended')).toThrow(InvalidTransitionError);
  });

  it('the API error handler answers 409 INVALID_TRANSITION', async () => {
    const app = express();
    app.get('/x', () => {
      throw new InvalidTransitionError('SM-1', 'ended', 'live');
    });
    app.use(createErrorHandler(new FixedClock(NOW), () => undefined));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/x`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'INVALID_TRANSITION' });
    await new Promise((resolve) => server.close(resolve));
  });
});

describe('end mapping applied by a running call', () => {
  async function live() {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    return { env, account, call };
  }

  it('client close 1000 → user_hangup → ended, charged, no refund', async () => {
    const { env, account, call } = await live();
    await call.frameAt(45);
    call.runtime.onClientClose(1000);
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended', end_reason: 'user_hangup', duration_sec: 45 });
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 45, call_sec_refunded: 0 });
  });

  it('engine error event before any audio → failed, nothing charged', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    await call.frameAt(5);
    // 재개 핸들이 없는 상태에서 연결이 끊기면 엔진은 engine_error로 끝난다(첫 오디오 전).
    await call.engine.dropConnection();
    await call.runtime.settled();
    expect(call.channel.audio).toHaveLength(0);
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'failed', end_reason: 'engine_error' });
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 0, call_sec_refunded: 0, call_starts: 1 });
    expect(call.channel.events.at(-1)).toEqual({ type: 'ended', end_reason: 'engine_error' });
  });

  it('engine error event after audio → ended_interrupted(engine_error) with the used seconds refunded', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    env.queueLiveScripts({ connections: [{}] });
    const call = await startLiveCall(env, account);
    // 핸들이 없는 턴이면 끊긴 뒤 재개할 수 없어 engine_error가 된다.
    await call.engine.playTurn({ prompt_token_count: 1_000_000, resume_handle: null });
    await call.frameAt(70);
    await call.engine.dropConnection();
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended_interrupted', end_reason: 'engine_error', duration_sec: 70 });
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 70, call_sec_refunded: 70 });
  });

  it('instruction_missing before any audio → ended_interrupted with refund, not failed', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    env.queueLiveScripts({ connections: [{ turns: [{ prompt_token_count: 1, audio_bytes: 0 }] }] });
    const call = await startLiveCall(env, account);
    await call.engine.playTurn();
    await call.runtime.settled();
    expect(call.channel.audio).toHaveLength(0);
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({
      status: 'ended_interrupted',
      end_reason: 'instruction_missing',
    });
    const usage = await readUsageDoc(env, account.uid, TODAY);
    expect(usage).not.toBeNull();
    expect(usage?.call_sec_used).toBe(usage?.call_sec_refunded);
    expect(opsAlertCodes(env)).toContain('INSTRUCTION_MISSING');
  });

  it('reconnect_exhausted before any audio → ended_interrupted, not failed', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    env.queueLiveScripts({ connections: [{}, ...Array.from({ length: 5 }, () => ({ fail: true }))] });
    const call = await startLiveCall(env, account);
    // 재개 핸들이 있어야 재연결을 시도하고, 오디오가 없어야 첫 오디오 전이다.
    await call.engine.playTurn({ prompt_token_count: 1_000_000, audio_bytes: 0 });
    await call.engine.dropConnection();
    await call.runtime.settled();
    expect(call.channel.audio).toHaveLength(0);
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({
      status: 'ended_interrupted',
      end_reason: 'reconnect_exhausted',
    });
  });

  it('reconnect_exhausted → ended_interrupted without refund', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    env.queueLiveScripts({ connections: [{}, ...Array.from({ length: 5 }, () => ({ fail: true }))] });
    const call = await startLiveCall(env, account);
    await call.engine.playTurn({ prompt_token_count: 1_000_000 });
    await call.frameAt(40);
    await call.engine.dropConnection();
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended_interrupted', end_reason: 'reconnect_exhausted' });
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 40, call_sec_refunded: 0 });
  });

  it('a second end after the call is already closed does not write again (409 is swallowed, usage unchanged)', async () => {
    const { env, account, call } = await live();
    await call.frameAt(20);
    call.runtime.onClientClose(1000);
    call.runtime.onClientClose(1006);
    await call.runtime.settled();
    expect(await readCall(env, account.uid, call.callId)).toMatchObject({ status: 'ended', end_reason: 'user_hangup' });
    expect(await readUsageDoc(env, account.uid, TODAY)).toMatchObject({ call_sec_used: 20 });
  });
});
