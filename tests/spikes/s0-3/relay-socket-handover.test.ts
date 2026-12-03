import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { FixedClock } from '../../../server/adapters/clock.js';
import { createSpikeLogger } from '../../../spikes/s0-1/logger.js';
import {
  attachLiveRelay,
  LIVE_RELAY_WS_PATH,
  type LiveRelayConnectOptions,
} from '../../../spikes/s0-3/relay.js';

const SECRET = 'FAKE_INTERNAL_SECRET_S0_3_HANDOVER_TEST_32B';

interface Client {
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  next: (type: string) => Promise<Record<string, unknown>>;
  closed: Promise<number>;
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'X-Internal-Secret': SECRET } });
    const msgs: Record<string, unknown>[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    const closed = new Promise<number>((res) => ws.on('close', (code) => res(code)));
    ws.on('error', reject);
    ws.on('open', () =>
      resolve({
        ws,
        msgs,
        closed,
        next: async (type) => {
          for (let i = 0; i < 2000; i += 1) {
            const idx = msgs.findIndex((m) => m.type === type);
            if (idx >= 0) return msgs.splice(idx, 1)[0]!;
            await new Promise<void>((r) => setTimeout(r, 2));
          }
          throw new Error(`timeout waiting for ${type}`);
        },
      }),
    );
  });
}

async function waitUntil(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (pred()) return;
    await new Promise<void>((r) => setTimeout(r, 2));
  }
  throw new Error('waitUntil timeout');
}

function sendClass(c: Client, reason: string): void {
  c.ws.send(JSON.stringify({ type: 'attach_class', attach_reason: reason }));
}

function frame(seq: number): Buffer {
  const b = Buffer.alloc(4 + 640, 0x11);
  b.writeUInt32BE(seq, 0);
  return b;
}

describe('spikes/s0-3/relay client socket handover', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(detachGraceMs = 60_000, liveGate?: Promise<void>) {
    const clock = new FixedClock('2026-12-03T06:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);
    const connectCalls: LiveRelayConnectOptions[] = [];
    const audio: number[] = [];
    let liveClosed = 0;
    const { wss, controller } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          connectCalls.push(opts);
          await liveGate;
          return {
            sendAudio: (_pcm, seq) => audio.push(seq),
            injectText: async () => {},
            close: () => {
              liveClosed += 1;
            },
          };
        },
        clock,
        logger,
        internalSecret: SECRET,
        detachGraceMs,
      },
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${LIVE_RELAY_WS_PATH}`;
    return { url, controller, connectCalls, audio, liveClosed: () => liveClosed };
  }

  it('keeps the same Live session when a second socket attaches with the same call_id, and old socket close does not end it', async () => {
    const { url, controller, connectCalls, audio, liveClosed } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-handover' }));
    expect(await a.next('ready')).toEqual({ type: 'ready' });
    a.ws.send(frame(1));
    await waitUntil(() => audio.length === 1);

    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-handover' }));
    expect(await b.next('ready')).toEqual({ type: 'ready', reattached: true });
    sendClass(b, 'rollover');
    expect(connectCalls).toHaveLength(1); // no second Gemini Live connection

    // old socket closes after the new one is attached
    a.ws.close(1000, 'rollover');
    await a.closed;
    expect(controller.getReport().status).toBe('active');
    expect(liveClosed()).toBe(0);

    b.ws.send(frame(2));
    await waitUntil(() => audio.length === 2);
    expect(audio).toEqual([1, 2]);

    // AI audio notifications now go to the new socket
    connectCalls[0]!.onAudio(new Uint8Array([1]));
    expect(await b.next('audio')).toEqual({ type: 'audio', seq: 1 });

    await waitUntil(() => controller.getReport().client_socket_rollovers === 1);
    const report = controller.getReport();
    expect(report.client_socket_attaches).toBe(1);
    expect(report.client_socket_rollovers).toBe(1);
    expect(report.client_socket_reconnects).toBe(0);
    expect(report.go_away_count).toBe(0);
    expect(report.resumes).toHaveLength(0);
    const attached = report.events.filter((e) => e.type === 'client_socket_attached');
    expect(attached).toHaveLength(1);
    expect(attached[0]?.meta).toEqual({ attach_count: 1, open_sockets: 2 });
    const classified = report.events.filter((e) => e.type === 'client_socket_classified');
    expect(classified).toHaveLength(1);
    expect(classified[0]?.meta).toMatchObject({ reason: 'rollover' });
    const detached = report.events.filter((e) => e.type === 'client_socket_detached');
    expect(detached[0]?.meta).toMatchObject({ superseded: true, close_code: 1000 });

    b.ws.close();
    await b.closed;
  });

  it('does not send ready on attach while Live is still connecting; one ready goes to every socket once it is up', async () => {
    let openLive!: () => void;
    const gate = new Promise<void>((r) => {
      openLive = r;
    });
    const { url, audio } = await setup(60_000, gate);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-early-attach' }));
    await new Promise<void>((r) => setTimeout(r, 30)); // Live connect is parked on the gate
    a.ws.send(frame(1)); // queued: Live is not up
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-early-attach' }));
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(a.msgs.filter((m) => m.type === 'ready')).toHaveLength(0);
    expect(b.msgs.filter((m) => m.type === 'ready')).toHaveLength(0);
    expect(audio).toEqual([]); // attaching a socket must not flush or change Live readiness

    openLive();
    expect(await a.next('ready')).toEqual({ type: 'ready' });
    expect(await b.next('ready')).toEqual({ type: 'ready' });
    await waitUntil(() => audio.length === 1);
    expect(audio).toEqual([1]); // flushed once by the Live-connected path
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(a.msgs.filter((m) => m.type === 'ready')).toHaveLength(0);
    expect(b.msgs.filter((m) => m.type === 'ready')).toHaveLength(0);
    a.ws.close();
    b.ws.close();
    await Promise.all([a.closed, b.closed]);
  });

  it('accepts frames from the old socket during the overlap', async () => {
    const { url, audio } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-overlap' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-overlap' }));
    await b.next('ready');
    a.ws.send(frame(7));
    b.ws.send(frame(8));
    await waitUntil(() => audio.length === 2);
    expect([...audio].sort()).toEqual([7, 8]);
    a.ws.close();
    b.ws.close();
    await Promise.all([a.closed, b.closed]);
  });

  it('ends the session on explicit end from a re-attached socket and closes both sockets', async () => {
    const { url, controller, liveClosed } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-end' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-end' }));
    await b.next('ready');
    b.ws.send(JSON.stringify({ type: 'end', end_reason: 'user_hangup' }));
    expect((await b.next('ended')).end_reason).toBe('user_hangup');
    expect(await a.closed).toBe(1000);
    expect(await b.closed).toBe(1000);
    expect(controller.getReport().status).toBe('ended');
    expect(liveClosed()).toBe(1);
  });

  it('survives an unexpected loss of the only socket until the client re-attaches within the grace period', async () => {
    const { url, controller, connectCalls, liveClosed } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-cut' }));
    await a.next('ready');
    a.ws.terminate();
    await a.closed;
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(controller.getReport().status).toBe('active');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-cut' }));
    expect(await b.next('ready')).toEqual({ type: 'ready', reattached: true });
    sendClass(b, 'reconnect');
    await waitUntil(() => controller.getReport().client_socket_reconnects === 1);
    expect(connectCalls).toHaveLength(1);
    expect(liveClosed()).toBe(0);
    const r = controller.getReport();
    expect(r.client_socket_attaches).toBe(1);
    expect(r.client_socket_reconnects).toBe(1);
    expect(r.client_socket_rollovers).toBe(0);
    const detached = r.events.filter((e) => e.type === 'client_socket_detached');
    expect(detached[0]?.meta).toMatchObject({ superseded: false, open_sockets: 0, close_code: 1006 });
    b.ws.close();
    await b.closed;
  });

  it('tears the session down when no socket re-attaches within the grace period', async () => {
    const { url, controller, liveClosed } = await setup(40);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-orphan' }));
    await a.next('ready');
    a.ws.terminate();
    await a.closed;
    await waitUntil(() => controller.getReport().status === 'ended');
    expect(liveClosed()).toBe(1);
    const ended = controller.getReport().events.find((e) => e.type === 'session_ended');
    expect(ended?.meta?.end_reason).toBe('ws_closed');
  });

  it('keeps goAway resume counting separate from client socket reconnects', async () => {
    const { url, controller, connectCalls } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-sep' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-sep' }));
    await b.next('ready');
    sendClass(b, 'rollover');
    await waitUntil(() => controller.getReport().client_socket_rollovers === 1);
    a.ws.close();
    await a.closed;
    connectCalls[0]!.onResumeHandle?.('H1');
    connectCalls[0]!.onGoAway({ timeLeft: '2s' });
    await b.next('resuming');
    await b.next('resumed');
    expect(connectCalls[1]?.resumeHandle).toBe('H1');
    const r = controller.getReport();
    expect(r.go_away_count).toBe(1);
    expect(r.client_socket_attaches).toBe(1);
    expect(r.client_socket_rollovers).toBe(1);
    expect(r.client_socket_reconnects).toBe(0);
    expect(r.resumes).toHaveLength(1);
    b.ws.close();
    await b.closed;
  });

  it('counts attach_class separately from attaches: initial and unknown values are ignored, each socket counts once', async () => {
    const { url, controller } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-class' }));
    await a.next('ready');
    sendClass(a, 'initial'); // the first socket: neither counter moves
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-class' }));
    await b.next('ready');
    const c = await connect(url);
    c.ws.send(JSON.stringify({ type: 'init', call_id: 'call-class' }));
    await c.next('ready');
    // attaching alone classifies nothing
    expect(controller.getReport().client_socket_attaches).toBe(2);
    expect(controller.getReport().client_socket_rollovers).toBe(0);
    expect(controller.getReport().client_socket_reconnects).toBe(0);

    sendClass(b, 'bogus');
    b.ws.send(JSON.stringify({ type: 'attach_class' }));
    sendClass(b, 'rollover');
    sendClass(b, 'rollover'); // duplicate from the same socket
    sendClass(c, 'reconnect');
    await waitUntil(() => controller.getReport().client_socket_reconnects === 1);
    const r = controller.getReport();
    expect(r.client_socket_attaches).toBe(2);
    expect(r.client_socket_rollovers).toBe(1);
    expect(r.client_socket_reconnects).toBe(1);
    const classes = r.events.filter((e) => e.type === 'client_socket_classified').map((e) => e.meta?.reason);
    expect(classes).toEqual(['initial', 'rollover', 'reconnect']);
    a.ws.close();
    b.ws.close();
    c.ws.close();
    await Promise.all([a.closed, b.closed, c.closed]);
  });

  it('ends the session at once when the last socket closes with 1000, even with a long grace period', async () => {
    const { url, controller, liveClosed } = await setup(600_000);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-normal-close' }));
    await a.next('ready');
    a.ws.close(1000, 'client_done');
    await a.closed;
    await waitUntil(() => controller.getReport().status === 'ended');
    expect(liveClosed()).toBe(1);
    const r = controller.getReport();
    expect(r.events.find((e) => e.type === 'session_ended')?.meta?.end_reason).toBe('ws_closed');
    const detached = r.events.filter((e) => e.type === 'client_socket_detached');
    expect(detached[0]?.meta).toMatchObject({ superseded: false, open_sockets: 0, close_code: 1000 });
  });

  it('keeps the session when an older socket closes with 1000 during the overlap, then ends when the last one closes with 1000', async () => {
    const { url, controller, liveClosed } = await setup(600_000);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-overlap-close' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-overlap-close' }));
    await b.next('ready');
    a.ws.close(1000, 'rollover');
    await a.closed;
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(controller.getReport().status).toBe('active');
    expect(liveClosed()).toBe(0);
    b.ws.close(1000, 'client_done');
    await b.closed;
    await waitUntil(() => controller.getReport().status === 'ended');
    expect(liveClosed()).toBe(1);
  });

  it('when the newest socket is cut and an older one is still open, sends on the older one and arms no grace timer', async () => {
    const { url, controller, connectCalls, liveClosed } = await setup(60);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-newest-cut' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-newest-cut' }));
    await b.next('ready');
    b.ws.terminate(); // newest socket lost (1006), the older one is still open
    await b.closed;
    await new Promise<void>((r) => setTimeout(r, 200)); // well past detachGraceMs
    expect(controller.getReport().status).toBe('active');
    expect(liveClosed()).toBe(0);
    connectCalls[0]!.onAudio(new Uint8Array([1]));
    expect(await a.next('audio')).toEqual({ type: 'audio', seq: 1 });
    const detached = controller.getReport().events.filter((e) => e.type === 'client_socket_detached');
    expect(detached).toHaveLength(1);
    expect(detached[0]?.meta).toMatchObject({ superseded: false, open_sockets: 1, close_code: 1006 });
    a.ws.close();
    await a.closed;
  });

  it('rejects a re-init of an ended call_id with ended instead of creating a new session (after end)', async () => {
    const { url, controller, connectCalls } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-done' }));
    await a.next('ready');
    a.ws.send(JSON.stringify({ type: 'end', end_reason: 'limit_reached' }));
    await a.next('ended');
    await a.closed;

    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-done' }));
    expect(await b.next('ended')).toEqual({ type: 'ended', end_reason: 'limit_reached' });
    expect(await b.closed).toBe(1000);
    expect(connectCalls).toHaveLength(1);
    expect(controller.getReport().client_socket_attaches).toBe(0);
  });

  it('rejects a re-init of an ended call_id after the grace period expired', async () => {
    const { url, controller, connectCalls } = await setup(40);
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-late' }));
    await a.next('ready');
    a.ws.terminate();
    await a.closed;
    await waitUntil(() => controller.getReport().status === 'ended');

    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-late' }));
    expect(await b.next('ended')).toEqual({ type: 'ended', end_reason: 'ws_closed' });
    expect(await b.closed).toBe(1000);
    expect(connectCalls).toHaveLength(1);
  });

  it('ignores init with an empty call_id', async () => {
    const { url, controller } = await setup();
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: '' }));
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(controller.getReport().status).toBe('idle');
    a.ws.close();
    await a.closed;
  });

  it('engine_error closes every overlapping client socket with ended', async () => {
    const clock = new FixedClock('2026-12-03T06:00:00.000Z');
    const logger = createSpikeLogger(clock, () => {});
    const app = express();
    const server = http.createServer(app);
    const calls: LiveRelayConnectOptions[] = [];
    const { wss } = attachLiveRelay(
      { app, server },
      {
        connectLive: async (opts) => {
          calls.push(opts);
          if (calls.length > 1) throw new Error('boom');
          return { sendAudio: () => {}, injectText: async () => {}, close: () => {} };
        },
        clock,
        logger,
        internalSecret: SECRET,
      },
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${LIVE_RELAY_WS_PATH}`;
    const a = await connect(url);
    a.ws.send(JSON.stringify({ type: 'init', call_id: 'call-engine-error' }));
    await a.next('ready');
    const b = await connect(url);
    b.ws.send(JSON.stringify({ type: 'init', call_id: 'call-engine-error' }));
    await b.next('ready');
    calls[0]!.onClose?.(); // Live drops -> reconnect throws
    expect((await a.next('ended')).end_reason).toBe('engine_error');
    expect((await b.next('ended')).end_reason).toBe('engine_error');
    expect(await a.closed).toBe(1011);
    expect(await b.closed).toBe(1011);
  });
});
