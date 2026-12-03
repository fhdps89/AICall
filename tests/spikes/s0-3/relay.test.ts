import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { FixedClock } from '../../../server/adapters/clock.js';
import { createSpikeLogger } from '../../../spikes/s0-1/logger.js';
import { createSpikeServer } from '../../../spikes/s0-1/server.js';
import {
  attachLiveRelay,
  LIVE_RELAY_REPORT_PATH,
  LIVE_RELAY_WS_PATH,
  MAX_CONSECUTIVE_RECONNECTS,
  MAX_PENDING_AUDIO_FRAMES,
  type LiveRelayConnectOptions,
  type LiveRelayConnection,
  type LiveRelayReport,
} from '../../../spikes/s0-3/relay.js';

const FAKE_INTERNAL_SECRET = 'FAKE_INTERNAL_SECRET_S0_3_RELAY_TEST_32B';

interface WsMessageCollector {
  ws: WebSocket;
  nextMessage: () => Promise<Record<string, unknown>>;
  messages: Record<string, unknown>[];
  close: () => Promise<void>;
}

function connectWsCollector(url: string, headers?: Record<string, string>): Promise<WsMessageCollector> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const messages: Record<string, unknown>[] = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        messages.push(parsed);
      }
    });

    ws.on('open', () => {
      resolve({
        ws,
        messages,
        nextMessage: () => {
          const queued = messages.shift();
          if (queued) {
            return Promise.resolve(queued);
          }
          return new Promise<Record<string, unknown>>((res) => {
            waiters.push(res);
          });
        },
        close: () =>
          new Promise<void>((res) => {
            if (ws.readyState === WebSocket.CLOSED) {
              res();
              return;
            }
            ws.once('close', () => res());
            ws.close();
          }),
      });
    });

    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      ws.terminate();
      reject(new Error(`Unexpected WS status ${res.statusCode ?? 0}`));
    });

    ws.on('error', (err) => {
      reject(err);
    });
  });
}

async function probeWsStatus(url: string, headers?: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.on('open', () => {
      ws.close();
      resolve({ status: 101, body: '' });
    });
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      res.on('end', () => {
        ws.terminate();
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    ws.on('error', (err) => {
      reject(err);
    });
  });
}

function makeAudioFrame(seq: number, fillByte = 0x11): Buffer {
  const frame = Buffer.alloc(4 + 640, fillByte);
  frame.writeUInt32BE(seq, 0);
  return frame;
}

async function waitUntil(predicate: () => boolean, maxTicks = 500): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for condition');
}

describe('spikes/s0-3/relay', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('rejects missing or wrong X-Internal-Secret with 404 on live WS and report route', async () => {
    const clock = new FixedClock('2026-12-03T02:00:00.000Z');
    const logLines: string[] = [];
    const logger = createSpikeLogger(clock, (line) => logLines.push(line));
    const app = express();
    const server = http.createServer(app);

    const { wss } = attachLiveRelay(
      { app, server },
      {
        connectLive: async () => ({
          sendAudio: () => {},
          injectText: async () => {},
          close: () => {},
        }),
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`;

    const missingHttp = await fetch(`${baseUrl}${LIVE_RELAY_REPORT_PATH}`);
    expect(missingHttp.status).toBe(404);
    expect(await missingHttp.text()).toBe('');

    const wrongHttp = await fetch(`${baseUrl}${LIVE_RELAY_REPORT_PATH}`, {
      headers: { 'X-Internal-Secret': 'FAKE_WRONG_SECRET' },
    });
    expect(wrongHttp.status).toBe(404);
    expect(await wrongHttp.text()).toBe('');

    const missingWs = await probeWsStatus(wsUrl);
    expect(missingWs.status).toBe(404);
    expect(missingWs.body).toBe('');

    const wrongWs = await probeWsStatus(wsUrl, { 'X-Internal-Secret': 'FAKE_WRONG_SECRET' });
    expect(wrongWs.status).toBe(404);
    expect(wrongWs.body).toBe('');

    expect(logLines.join('\n')).not.toContain(FAKE_INTERNAL_SECRET);
  });

  it('waits for turnComplete on mid-turn goAway, reconnects with resumeHandle, and records token/injection metrics', async () => {
    const clock = new FixedClock('2026-12-03T02:00:00.000Z');
    const logLines: string[] = [];
    const logger = createSpikeLogger(clock, (line) => logLines.push(line));
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];
    const closedAttempts: number[] = [];
    const sentAudioSeqs: number[] = [];
    const injectedTurns: Array<{ kind: 'nudge' | 'wrap_up'; text: string }> = [];

    const { wss } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          const attemptIdx = connectCalls.length + 1;
          connectCalls.push(opts);
          if (attemptIdx === 2) {
            clock.advanceBy(150);
          }
          const conn: LiveRelayConnection = {
            sendAudio: (_pcm16k, seq) => {
              sentAudioSeqs.push(seq);
            },
            injectText: async (turn) => {
              injectedTurns.push(turn);
            },
            close: () => {
              closedAttempts.push(attemptIdx);
            },
          };
          return conn;
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`;

    const client = await connectWsCollector(wsUrl, { 'X-Internal-Secret': FAKE_INTERNAL_SECRET });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-midturn-1' }));
    const readyMsg = await client.nextMessage();
    expect(readyMsg).toEqual({ type: 'ready' });
    expect(connectCalls).toHaveLength(1);

    const firstOpts = connectCalls[0]!;
    firstOpts.onResumeHandle?.('FAKE_RESUME_HANDLE_1');
    firstOpts.onUsage({ promptTokenCount: 842, totalTokens: 900 });
    firstOpts.onAudio(new Uint8Array([1, 2, 3, 4]));

    const audioMsg = await client.nextMessage();
    expect(audioMsg).toEqual({ type: 'audio', seq: 1 });

    // Trigger goAway mid-turn: must NOT reconnect until onTurnComplete fires
    firstOpts.onGoAway({ timeLeft: '20s' });
    await Promise.resolve();
    expect(connectCalls).toHaveLength(1);
    expect(closedAttempts).toEqual([]);
    expect(client.messages).toEqual([]);

    // Complete current turn -> triggers reconnect with resumeHandle
    clock.advanceBy(300);
    firstOpts.onTurnComplete(1200);

    const resumingMsg = await client.nextMessage();
    const resumedMsg = await client.nextMessage();
    expect(resumingMsg).toEqual({ type: 'resuming' });
    expect(resumedMsg).toEqual({ type: 'resumed' });

    expect(connectCalls).toHaveLength(2);
    expect(closedAttempts).toEqual([1]);
    expect(connectCalls[1]?.resumeHandle).toBe('FAKE_RESUME_HANDLE_1');

    // Forward binary [4B uint32BE seq + PCM] and mid-session inject_text on resumed connection
    const frame = Buffer.alloc(4 + 640, 0x11);
    frame.writeUInt32BE(42, 0);
    client.ws.send(frame);

    client.ws.send(
      JSON.stringify({
        type: 'inject_text',
        kind: 'nudge',
        text: 'Ask about hotel breakfast.',
      }),
    );
    const injectAck = await client.nextMessage();
    expect(injectAck).toEqual({ type: 'inject_text_result', kind: 'nudge', ok: true });
    expect(sentAudioSeqs).toEqual([42]);
    expect(injectedTurns).toEqual([{ kind: 'nudge', text: 'Ask about hotel breakfast.' }]);

    const reportRes = await fetch(`${baseUrl}${LIVE_RELAY_REPORT_PATH}`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json()) as LiveRelayReport;

    expect(report.call_id).toBe('call-midturn-1');
    expect(report.first_turn_prompt_token_received).toBe(true);
    expect(report.first_turn_prompt_token_count).toBe(842);
    expect(report.go_away_count).toBe(1);
    expect(report.user_audio_frames).toBe(1);
    expect(report.resumes).toEqual([
      {
        attempt: 1,
        started_at: '2026-12-03T02:00:00.300Z',
        completed_at: '2026-12-03T02:00:00.450Z',
        duration_ms: 150,
        used_resume_handle: true,
        ok: true,
        error_class: null,
      },
    ]);
    expect(report.text_injections).toEqual([
      {
        at: '2026-12-03T02:00:00.450Z',
        kind: 'nudge',
        ok: true,
        error_class: null,
      },
    ]);
    expect(logLines.join('\n')).not.toContain(FAKE_INTERNAL_SECRET);
  });

  it('integrates with createSpikeServer alongside ws-echo and records failed text injection', async () => {
    const clock = new FixedClock('2026-12-03T03:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const { server, wss, liveWss } = createSpikeServer({
      env: {
        FIREBASE_SERVICE_ACCOUNT_JSON: 'FAKE_SA',
        ONCALL_V2_INTERNAL_SECRET: FAKE_INTERNAL_SECRET,
      },
      clock,
      logger,
      detectFfmpeg: async () => false,
      runFirestoreRoundtrip: async () => ({
        collection: 'spike_s0',
        doc_id: 'doc1',
        wrote: true,
        read_matched: true,
        deleted: true,
        latency_ms: 1,
      }),
      encoders: { encodeFfmpeg: null, encodeLamejs: null },
      probeModels: async () => ({ results: [], tts_speech_rate: null }),
      liveRelay: {
        connectLive: async () => ({
          sendAudio: () => {},
          injectText: async () => {
            const err = new Error('UNSUPPORTED') as Error & { code: string };
            err.code = 'INJECT_UNSUPPORTED';
            throw err;
          },
          close: () => {},
        }),
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    cleanups.push(async () => {
      const sockets: WebSocketServer[] = liveWss ? [wss, liveWss] : [wss];
      for (const s of sockets) {
        for (const client of s.clients) {
          client.terminate();
        }
        await new Promise<void>((res) => s.close(() => res()));
      }
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Verify existing S0-1 ws-echo still works
    const echoClient = await connectWsCollector(`ws://127.0.0.1:${addr.port}/internal/spike/ws-echo`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => echoClient.close());
    const connectedMsg = await echoClient.nextMessage();
    expect(connectedMsg.type).toBe('connected');

    // Verify S0-3 live relay and failed injection reporting
    const liveClient = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => liveClient.close());
    liveClient.ws.send(JSON.stringify({ type: 'init', call_id: 'call-inject-fail' }));
    expect(await liveClient.nextMessage()).toEqual({ type: 'ready' });

    liveClient.ws.send(
      JSON.stringify({ type: 'inject_text', kind: 'wrap_up', text: 'Wrap up in 60s.' }),
    );
    expect(await liveClient.nextMessage()).toEqual({
      type: 'inject_text_result',
      kind: 'wrap_up',
      ok: false,
    });

    const reportRes = await fetch(`${baseUrl}${LIVE_RELAY_REPORT_PATH}`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json()) as LiveRelayReport;
    expect(report.text_injections).toEqual([
      {
        at: '2026-12-03T03:00:00.000Z',
        kind: 'wrap_up',
        ok: false,
        error_class: 'INJECT_UNSUPPORTED',
      },
    ]);
  });

  it('flushes pendingAudioQueue frames in seq order after goAway reconnect completes', async () => {
    const clock = new FixedClock('2026-12-03T04:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];
    const sentAudioSeqs: number[] = [];
    const resolveSecondConnectRef: { current?: (conn: LiveRelayConnection) => void } = {};

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          if (connectCalls.length === 2) {
            return new Promise<LiveRelayConnection>((resolve) => {
              resolveSecondConnectRef.current = resolve;
            });
          }
          return {
            sendAudio: (_pcm16k, seq) => {
              sentAudioSeqs.push(seq);
            },
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-queue-flush' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    connectCalls[0]!.onResumeHandle?.('FAKE_HANDLE_FLUSH');
    connectCalls[0]!.onGoAway({ timeLeft: '10s' });
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });
    expect(controller.getReport().status).toBe('resuming');

    // Send frames out-of-order while reconnect is still pending
    client.ws.send(makeAudioFrame(10));
    client.ws.send(makeAudioFrame(12));
    client.ws.send(makeAudioFrame(11));

    await waitUntil(() => controller.getReport().user_audio_frames === 3);
    expect(sentAudioSeqs).toEqual([]);

    // Complete 2nd connection and verify queued frames flush in seq order
    const resolveSecondConnect = resolveSecondConnectRef.current;
    if (!resolveSecondConnect) {
      throw new Error('Expected second connectLive call to register resolve callback');
    }
    resolveSecondConnect({
      sendAudio: (_pcm16k: Uint8Array, seq: number) => {
        sentAudioSeqs.push(seq);
      },
      injectText: async () => {},
      close: () => {},
    });

    expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    expect(sentAudioSeqs).toEqual([10, 11, 12]);

    // Subsequent frame after resume also forwards in order
    client.ws.send(makeAudioFrame(13));
    await waitUntil(() => sentAudioSeqs.length === 4);
    expect(sentAudioSeqs).toEqual([10, 11, 12, 13]);
  });

  it('transitions to ended and sends engine_error when second connectLive throws during reconnect', async () => {
    const clock = new FixedClock('2026-12-03T05:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          if (connectCalls.length === 2) {
            clock.advanceBy(80);
            throw Object.assign(new Error('reconnect refused'), { code: 'ECONNREFUSED' });
          }
          return {
            sendAudio: () => {},
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-reconnect-fail' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    connectCalls[0]!.onGoAway({ timeLeft: '5s' });
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });
    expect(await client.nextMessage()).toEqual({ type: 'ended', end_reason: 'engine_error' });

    const report = controller.getReport();
    expect(report.status).toBe('ended');
    expect(report.resumes).toHaveLength(1);
    expect(report.resumes[0]).toMatchObject({
      attempt: 1,
      ok: false,
      error_class: 'ECONNREFUSED',
    });
    expect(report.events.some((e) => e.type === 'reconnect_failed')).toBe(true);
    expect(
      report.events.some((e) => e.type === 'session_ended' && e.meta?.end_reason === 'engine_error'),
    ).toBe(true);
  });

  it('reconnects with resumeHandle when onClose fires mid-turn without turnComplete or unexpectedly', async () => {
    const clock = new FixedClock('2026-12-03T06:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          return {
            sendAudio: () => {},
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-close-without-turncomplete' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    // Start a turn, receive goAway mid-turn, then close without turnComplete
    connectCalls[0]!.onResumeHandle?.('FAKE_HANDLE_BEFORE_CLOSE');
    connectCalls[0]!.onAudio(new Uint8Array([1, 2, 3]));
    expect(await client.nextMessage()).toEqual({ type: 'audio', seq: 1 });
    connectCalls[0]!.onGoAway({ timeLeft: '2s' });
    expect(connectCalls).toHaveLength(1);

    connectCalls[0]!.onClose?.();
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });
    expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    expect(connectCalls).toHaveLength(2);
    expect(connectCalls[1]?.resumeHandle).toBe('FAKE_HANDLE_BEFORE_CLOSE');
    expect(controller.getReport().status).toBe('active');

    // Unexpected close without prior goAway also triggers reconnect
    connectCalls[1]!.onResumeHandle?.('FAKE_HANDLE_UNEXPECTED');
    connectCalls[1]!.onClose?.();
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });
    expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    expect(connectCalls).toHaveLength(3);
    expect(connectCalls[2]?.resumeHandle).toBe('FAKE_HANDLE_UNEXPECTED');
  });

  it('records audio_queue_overflow event when pendingAudioQueue exceeds MAX_PENDING_AUDIO_FRAMES', async () => {
    const clock = new FixedClock('2026-12-03T07:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];
    const sentAudioSeqs: number[] = [];
    const resolveSecondConnectRef: { current?: (conn: LiveRelayConnection) => void } = {};

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          if (connectCalls.length === 2) {
            return new Promise<LiveRelayConnection>((resolve) => {
              resolveSecondConnectRef.current = resolve;
            });
          }
          return {
            sendAudio: (_pcm16k, seq) => {
              sentAudioSeqs.push(seq);
            },
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-queue-overflow' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    connectCalls[0]!.onGoAway({ timeLeft: '10s' });
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });

    const totalFrames = MAX_PENDING_AUDIO_FRAMES + 2;
    for (let seq = 1; seq <= totalFrames; seq += 1) {
      client.ws.send(makeAudioFrame(seq));
    }

    await waitUntil(() => controller.getReport().user_audio_frames === totalFrames);

    const resolveSecondConnect = resolveSecondConnectRef.current;
    if (!resolveSecondConnect) {
      throw new Error('Expected second connectLive call to register resolve callback');
    }
    resolveSecondConnect({
      sendAudio: (_pcm16k: Uint8Array, seq: number) => {
        sentAudioSeqs.push(seq);
      },
      injectText: async () => {},
      close: () => {},
    });

    expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    expect(sentAudioSeqs).toHaveLength(MAX_PENDING_AUDIO_FRAMES);
    expect(sentAudioSeqs[0]).toBe(1);
    expect(sentAudioSeqs[MAX_PENDING_AUDIO_FRAMES - 1]).toBe(MAX_PENDING_AUDIO_FRAMES);

    const overflowEvents = controller
      .getReport()
      .events.filter((e) => e.type === 'audio_queue_overflow');
    expect(overflowEvents).toHaveLength(2);
    expect(overflowEvents.map((e) => e.meta?.seq)).toEqual([
      MAX_PENDING_AUDIO_FRAMES + 1,
      MAX_PENDING_AUDIO_FRAMES + 2,
    ]);
  });

  it('finalizes first_turn_prompt_token_received as false when first usage is null before first turnComplete even if later turns report numbers', async () => {
    const clock = new FixedClock('2026-12-03T08:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          return {
            sendAudio: () => {},
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-null-first-usage' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    const firstOpts = connectCalls[0]!;
    firstOpts.onUsage({ promptTokenCount: null });
    firstOpts.onTurnComplete(400);
    // Second turn receives numeric usage: must NOT overwrite first_turn_prompt_token_received
    firstOpts.onUsage({ promptTokenCount: 777 });

    const reportRes = await fetch(`${baseUrl}${LIVE_RELAY_REPORT_PATH}`, {
      headers: { 'X-Internal-Secret': FAKE_INTERNAL_SECRET },
    });
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json()) as LiveRelayReport;
    expect(report.first_turn_prompt_token_received).toBe(false);
    expect(report.first_turn_prompt_token_count).toBeNull();
    expect(controller.getReport().first_turn_prompt_token_received).toBe(false);
  });

  it('stops reconnecting after MAX_CONSECUTIVE_RECONNECTS without turn_complete, closes as engine_error, and sends ended', async () => {
    const clock = new FixedClock('2026-12-03T09:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    let connectCount = 0;

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCount += 1;
          queueMicrotask(() => {
            opts.onClose?.();
          });
          return {
            sendAudio: () => {},
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-reconnect-loop' }));

    const receivedTypes: string[] = [];
    let endedMsg: Record<string, unknown> | null = null;
    while (!endedMsg) {
      const msg = await client.nextMessage();
      receivedTypes.push(String(msg.type));
      if (msg.type === 'ended') {
        endedMsg = msg;
      }
    }

    expect(MAX_CONSECUTIVE_RECONNECTS).toBe(3);
    expect(endedMsg).toEqual({ type: 'ended', end_reason: 'engine_error' });
    expect(connectCount).toBe(1 + MAX_CONSECUTIVE_RECONNECTS);
    expect(receivedTypes).toEqual([
      'ready',
      'resuming',
      'resumed',
      'resuming',
      'resumed',
      'resuming',
      'resumed',
      'ended',
    ]);

    const report = controller.getReport();
    expect(report.status).toBe('ended');
    expect(report.resumes).toHaveLength(MAX_CONSECUTIVE_RECONNECTS);
    expect(
      report.events.some((e) => e.type === 'session_ended' && e.meta?.end_reason === 'engine_error'),
    ).toBe(true);
  });

  it('resets consecutive reconnect counter when onTurnComplete fires so normal single resume is unaffected', async () => {
    const clock = new FixedClock('2026-12-03T10:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);

    const connectCalls: LiveRelayConnectOptions[] = [];

    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          return {
            sendAudio: () => {},
            injectText: async () => {},
            close: () => {},
          };
        },
        clock,
        logger,
        internalSecret: FAKE_INTERNAL_SECRET,
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    });

    const addr = server.address() as AddressInfo;
    const client = await connectWsCollector(`ws://127.0.0.1:${addr.port}${LIVE_RELAY_WS_PATH}`, {
      'X-Internal-Secret': FAKE_INTERNAL_SECRET,
    });
    cleanups.push(() => client.close());

    client.ws.send(JSON.stringify({ type: 'init', call_id: 'call-normal-resume-reset' }));
    expect(await client.nextMessage()).toEqual({ type: 'ready' });

    // Perform MAX_CONSECUTIVE_RECONNECTS resumes, separated by onTurnComplete after the 3rd resume
    for (let i = 0; i < MAX_CONSECUTIVE_RECONNECTS; i += 1) {
      connectCalls[i]!.onClose?.();
      expect(await client.nextMessage()).toEqual({ type: 'resuming' });
      expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    }
    expect(connectCalls).toHaveLength(1 + MAX_CONSECUTIVE_RECONNECTS);

    // A normal turn completes -> resets consecutive reconnect counter to 0
    connectCalls[MAX_CONSECUTIVE_RECONNECTS]!.onTurnComplete(500);

    // Another single resume still succeeds cleanly
    connectCalls[MAX_CONSECUTIVE_RECONNECTS]!.onClose?.();
    expect(await client.nextMessage()).toEqual({ type: 'resuming' });
    expect(await client.nextMessage()).toEqual({ type: 'resumed' });
    expect(connectCalls).toHaveLength(2 + MAX_CONSECUTIVE_RECONNECTS);
    expect(controller.getReport().status).toBe('active');
  });
});
