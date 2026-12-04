import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { LiveEngine } from '../../../server/adapters/liveEngine.js';
import { SESSION_COOKIE_NAME, SESSION_MAX_AGE_SEC } from '../../../server/config/session.js';
import { newUlid } from '../../../server/lib/ulid.js';
import { CALL_WS_CLOSE, CALL_WS_PATH, type ClientWsEvent } from '../../../shared/types/ws.js';
import { createTestEnv, TEST_ALLOWED_ORIGIN, type TestEnv } from '../../helpers/createTestEnv.js';
import { readCall, seedCall, seedCallReadyAccount, seedUsage, startLiveCall } from '../../helpers/callFixtures.js';

const NOW = '2026-12-03T01:00:00.000Z';

type Server = Awaited<ReturnType<TestEnv['startServer']>>;
const servers: Server[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function boot(env: TestEnv): Promise<Server> {
  const server = await env.startServer();
  servers.push(server);
  return server;
}

function cookieFor(env: TestEnv, uid: string): string {
  return `${SESSION_COOKIE_NAME}=${env.auth.issueSessionCookie({ uid, email: `${uid}@example.test` }, SESSION_MAX_AGE_SEC * 1000)}`;
}

interface Client {
  ws: WebSocket;
  events: ClientWsEvent[];
  closed: Promise<{ code: number; reason: string }>;
  opened: Promise<void>;
}

function connect(url: string, headers: Record<string, string>): Client {
  const ws = new WebSocket(url, { headers });
  sockets.push(ws);
  const events: ClientWsEvent[] = [];
  ws.on('message', (data, isBinary) => {
    if (!isBinary) events.push(JSON.parse(data.toString()) as ClientWsEvent);
  });
  ws.on('error', () => undefined);
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, events, closed, opened };
}

/** 업그레이드가 거절되면 그 HTTP 상태를, 열리면 101을 돌려준다. */
function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    sockets.push(ws);
    ws.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    ws.on('open', () => resolve(101));
    ws.on('error', () => undefined);
  });
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

describe('acceptance 1: WS upgrade checks', () => {
  it('rejects without a session cookie (401) and with a bad cookie (401)', async () => {
    const env = createTestEnv({ now: NOW });
    await seedCallReadyAccount(env, { uid: 'u1' });
    const server = await boot(env);
    const url = `${server.wsUrl}${CALL_WS_PATH}`;
    expect(await upgradeStatus(url, { Origin: TEST_ALLOWED_ORIGIN })).toBe(401);
    expect(await upgradeStatus(url, { Origin: TEST_ALLOWED_ORIGIN, Cookie: `${SESSION_COOKIE_NAME}=forged` })).toBe(401);
  });

  it('rejects an Origin outside the allow list or a missing Origin (403), even with a valid cookie', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const url = `${server.wsUrl}${CALL_WS_PATH}`;
    const cookie = cookieFor(env, account.uid);
    expect(await upgradeStatus(url, { Origin: 'https://evil.example.test', Cookie: cookie })).toBe(403);
    expect(await upgradeStatus(url, { Cookie: cookie })).toBe(403);
    expect(await upgradeStatus(url, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookie })).toBe(101);
  });

  it('has no query-string token: any query string is refused (400), and other paths 404', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const headers = { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) };
    expect(await upgradeStatus(`${server.wsUrl}${CALL_WS_PATH}?token=abc`, headers)).toBe(400);
    expect(await upgradeStatus(`${server.wsUrl}/ws/other`, headers)).toBe(404);
  });

  it('a session without consent is refused at upgrade (403)', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await env.seedAccount({});
    const server = await boot(env);
    expect(await upgradeStatus(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) })).toBe(403);
  });
});

describe('acceptance 1: init frame', () => {
  it('a never-issued call_id is refused with 4404 and the socket closes', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const client = connect(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) });
    await client.opened;
    client.ws.send(JSON.stringify({ type: 'init', call_id: newUlid(env.clock) }));
    expect((await client.closed).code).toBe(CALL_WS_CLOSE.NOT_FOUND);
    expect(env.liveEngines).toHaveLength(0);
  });

  it("someone else's call_id gets the same 4404 (existence is not revealed) and the call is untouched", async () => {
    const env = createTestEnv({ now: NOW });
    const owner = await seedCallReadyAccount(env, { uid: 'owner' });
    const other = await seedCallReadyAccount(env, { uid: 'other' });
    const foreign = await seedCall(env, owner.uid, { status: 'created' });
    const server = await boot(env);
    const client = connect(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, other.uid) });
    await client.opened;
    client.ws.send(JSON.stringify({ type: 'init', call_id: foreign.call_id }));
    expect((await client.closed).code).toBe(CALL_WS_CLOSE.NOT_FOUND);
    expect((await readCall(env, owner.uid, foreign.call_id)).status).toBe('created');
    expect(env.liveEngines).toHaveLength(0);
  });

  it('malformed init and binary before init are refused with 4400', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const headers = { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) };
    const a = connect(`${server.wsUrl}${CALL_WS_PATH}`, headers);
    await a.opened;
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'not-a-ulid' }));
    expect((await a.closed).code).toBe(CALL_WS_CLOSE.BAD_REQUEST);
    const b = connect(`${server.wsUrl}${CALL_WS_PATH}`, headers);
    await b.opened;
    b.ws.send(new Uint8Array([0, 0, 0, 1, 1, 2]));
    expect((await b.closed).code).toBe(CALL_WS_CLOSE.BAD_REQUEST);
    const c = connect(`${server.wsUrl}${CALL_WS_PATH}`, headers);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'init', call_id: newUlid(env.clock), token: 'x' }));
    expect((await c.closed).code).toBe(CALL_WS_CLOSE.BAD_REQUEST);
  });

  it('a valid init starts the call (ready), and a second init closes the socket with 4409', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const request = await env.authedRequest(account.uid);
    const { call_id: callId } = (await (await request.post('/api/calls', {})).json()) as { call_id: string };
    const client = connect(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) });
    await client.opened;
    client.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    await until(() => client.events.some((event) => event.type === 'ready'));
    expect((await readCall(env, account.uid, callId)).status).toBe('live');

    client.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    expect((await client.closed).code).toBe(CALL_WS_CLOSE.CONFLICT);
    // 소켓이 닫혔으니 통화는 종료 처리된다(ended 이후 상태).
    await env.calls.runtimeFor(account.uid)?.settled();
    await until(() => env.calls.runtimeFor(account.uid) === undefined || env.calls.runtimeFor(account.uid)?.status === 'ended');
    await request.close();
  });

  it('a call_id that already started cannot be initialised again from a new socket (4409)', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const request = await env.authedRequest(account.uid);
    const { call_id: callId } = (await (await request.post('/api/calls', {})).json()) as { call_id: string };
    const headers = { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) };
    const first = connect(`${server.wsUrl}${CALL_WS_PATH}`, headers);
    await first.opened;
    first.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    await until(() => first.events.some((event) => event.type === 'ready'));
    const second = connect(`${server.wsUrl}${CALL_WS_PATH}`, headers);
    await second.opened;
    second.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    expect((await second.closed).code).toBe(CALL_WS_CLOSE.CONFLICT);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    expect(env.liveEngines).toHaveLength(1);
    await request.close();
  });
});

describe('client closes while the engine is still connecting', () => {
  it('the call still ends (user_hangup path) once the connection finishes, instead of staying live', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const request = await env.authedRequest(account.uid);
    // 엔진 연결을 직접 붙잡는다.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = env.calls.deps as unknown as { createLiveEngine: () => LiveEngine };
    const original = deps.createLiveEngine;
    deps.createLiveEngine = () => {
      const engine = original();
      const start = engine.start.bind(engine);
      engine.start = async (...args) => {
        await gate;
        return start(...args);
      };
      return engine;
    };
    const { call_id: callId } = (await (await request.post('/api/calls', {})).json()) as { call_id: string };
    const client = connect(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) });
    await client.opened;
    client.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    await until(() => env.liveEngines.length === 1);
    client.ws.close(1000);
    await client.closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    await until(() => env.calls.runtimeFor(account.uid) === undefined);
    const session = await readCall(env, account.uid, callId);
    expect(session.status).toBe('ended');
    expect(session.end_reason).toBe('user_hangup');
    deps.createLiveEngine = original;
    await request.close();
  });
});

describe('S5-2 acceptance 2: t_first_audio_ms is recorded on every call', () => {
  it('over the real socket: POST at t0, first AI audio at t0+1500ms → t_first_audio_ms = 1500 after hangup, and a call_first_audio log line', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const server = await boot(env);
    const request = await env.authedRequest(account.uid);
    const t0 = env.clock.now().getTime();
    const { call_id: callId } = (await (await request.post('/api/calls', {})).json()) as { call_id: string };
    env.clock.set(t0 + 700);
    const client = connect(`${server.wsUrl}${CALL_WS_PATH}`, { Origin: TEST_ALLOWED_ORIGIN, Cookie: cookieFor(env, account.uid) });
    let binaryFrames = 0;
    client.ws.on('message', (_data, isBinary) => {
      if (isBinary) binaryFrames += 1;
    });
    await client.opened;
    client.ws.send(JSON.stringify({ type: 'init', call_id: callId }));
    await until(() => client.events.some((event) => event.type === 'ready'));
    env.clock.set(t0 + 1500);
    await env.liveEngines[0]?.playTurn({ prompt_token_count: 1_000_000, audio_bytes: 4800 });
    await until(() => binaryFrames > 0);
    env.clock.set(t0 + 20_000);
    client.ws.close(CALL_WS_CLOSE.NORMAL);
    await client.closed;
    await until(() => env.calls.runtimeFor(account.uid) === undefined);
    const session = await readCall(env, account.uid, callId);
    expect(session).toMatchObject({ status: 'ended', end_reason: 'user_hangup', t_first_audio_ms: 1500 });
    const hook = env.logs.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line.stage === 'call_first_audio');
    expect(hook).toMatchObject({ call_id: callId, t_first_audio_ms: 1500 });
    await request.close();
  });

  type Ending = 'user_hangup' | 'network_drop' | 'limit_reached' | 'engine_error' | 'reconnect_exhausted' | 'instruction_missing';
  const endings: Ending[] = ['user_hangup', 'network_drop', 'limit_reached', 'engine_error', 'reconnect_exhausted', 'instruction_missing'];

  for (const ending of endings) {
    it(`${ending}: the end transaction writes the measured value (audio at +1200ms)`, async () => {
      const env = createTestEnv({ now: NOW });
      const account = await seedCallReadyAccount(env);
      if (ending === 'limit_reached') await seedUsage(env, account.uid, '2026-12-03', { used: 1800 - 90 });
      if (ending === 'reconnect_exhausted') env.queueLiveScripts({ connections: [{}, ...Array.from({ length: 5 }, () => ({ fail: true }))] });
      if (ending === 'instruction_missing') env.queueLiveScripts({ connections: [{ turns: [{ prompt_token_count: 1, audio_bytes: 4800 }] }] });
      const t0 = env.clock.now().getTime();
      const call = await startLiveCall(env, account);
      env.clock.set(t0 + 1200);
      if (ending === 'instruction_missing') {
        await call.engine.playTurn();
      } else {
        await call.engine.playTurn({ prompt_token_count: 1_000_000, audio_bytes: 4800, ...(ending === 'engine_error' ? { resume_handle: null } : {}) });
      }
      await call.runtime.settled();
      expect(call.channel.audio.length).toBeGreaterThan(0);
      switch (ending) {
        case 'user_hangup':
          await call.frameAt(30);
          call.runtime.onClientClose(CALL_WS_CLOSE.NORMAL);
          break;
        case 'network_drop':
          await call.frameAt(30);
          call.runtime.onClientClose(1006);
          break;
        case 'limit_reached':
          await call.frameAt(95);
          break;
        case 'engine_error':
        case 'reconnect_exhausted':
          await call.frameAt(30);
          await call.engine.dropConnection();
          break;
        case 'instruction_missing':
          break;
      }
      await call.runtime.settled();
      const session = await readCall(env, account.uid, call.callId);
      expect(session.end_reason).toBe(ending);
      expect(session.t_first_audio_ms).toBe(1200);
    });
  }

  it('a call that ends before any AI audio still gets the field written (null), not left out', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const call = await startLiveCall(env, account);
    await call.frameAt(5);
    call.runtime.onClientClose(CALL_WS_CLOSE.NORMAL);
    await call.runtime.settled();
    const session = await readCall(env, account.uid, call.callId);
    expect(session.status).toBe('ended');
    expect(session).toHaveProperty('t_first_audio_ms', null);
    expect(session.ended_at).not.toBeNull();
  });

  it('the value is the server clock of the first forwarded AI audio minus started_at (2999 ms here), later audio does not move it', async () => {
    const env = createTestEnv({ now: NOW });
    const account = await seedCallReadyAccount(env);
    const t0 = env.clock.now().getTime();
    const call = await startLiveCall(env, account);
    env.clock.set(t0 + 2999);
    await call.engine.playTurn({ prompt_token_count: 1_000_000 });
    env.clock.set(t0 + 4000);
    await call.engine.playTurn({ prompt_token_count: 1_000_000 });
    env.clock.set(t0 + 5000);
    call.runtime.onClientClose(CALL_WS_CLOSE.NORMAL);
    await call.runtime.settled();
    expect((await readCall(env, account.uid, call.callId)).t_first_audio_ms).toBe(2999);
  });
});
