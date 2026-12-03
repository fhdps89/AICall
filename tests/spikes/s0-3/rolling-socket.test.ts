import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RollingSocket } from '../../../spikes/s0-3/rolling-socket.js';

describe('spikes/s0-3/rolling-socket', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function cuttingServer(cutAfterMs: number) {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'connected' }));
      ws.on('message', (d) => ws.send(JSON.stringify({ type: 'echo', payload: d.toString('utf8') })));
      const t = setTimeout(() => ws.terminate(), cutAfterMs); // simulates proxy cut -> 1006
      ws.on('close', () => clearTimeout(t));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function run(url: string, rolloverMs: number, totalMs: number) {
    let sent = 0;
    let missed = 0;
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs,
      isReady: (m) => m.type === 'connected',
    });
    rs.start();
    const timer = setInterval(() => {
      sent += 1;
      if (!rs.send(JSON.stringify({ n: sent }))) missed += 1;
    }, 10);
    await new Promise<void>((r) => setTimeout(r, totalMs));
    clearInterval(timer);
    rs.stop();
    await new Promise<void>((r) => setTimeout(r, 50));
    return { rs, sent, missed };
  }

  it('rolls over before the cut: no unexpected closes and no missed sends', async () => {
    const url = await cuttingServer(300);
    const { rs, missed } = await run(url, 120, 1000);
    expect(rs.rollovers).toBeGreaterThanOrEqual(5);
    expect(rs.unexpectedCloses).toBe(0);
    expect(rs.reconnects).toBe(0);
    expect(missed).toBeLessThanOrEqual(1); // only the initial connect window
    expect(rs.closes.filter((c) => c.code === 1006)).toHaveLength(0);
  });

  it('reconnects when the cut comes before the rollover', async () => {
    const url = await cuttingServer(150);
    const { rs } = await run(url, 5000, 1500); // first retry waits 250ms (backoff)
    expect(rs.unexpectedCloses).toBeGreaterThanOrEqual(2);
    expect(rs.reconnects).toBeGreaterThanOrEqual(2);
    expect(rs.rollovers).toBe(0);
  });

  async function reservedPort(): Promise<number> {
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    return port;
  }

  async function listenOn(port: number) {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'connected' })));
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
  }

  it('keeps retrying through a server outage longer than the old failure count and recovers', async () => {
    const port = await reservedPort();
    const logs: string[] = [];
    let finals = 0;
    let readies = 0;
    const rs = new RollingSocket({
      url: `ws://127.0.0.1:${port}`,
      headers: {},
      rolloverMs: 60_000,
      reconnectBudgetMs: 5000,
      isReady: (m) => m.type === 'connected',
      onReady: () => {
        readies += 1;
      },
      onLog: (event) => logs.push(event),
      onFinalClose: () => {
        finals += 1;
      },
    });
    rs.start();
    await new Promise<void>((r) => setTimeout(r, 1800)); // refused at t=0, 0.25, 0.75, 1.75
    expect(rs.unexpectedCloses).toBeGreaterThanOrEqual(3);
    await listenOn(port);
    for (let i = 0; i < 200 && readies === 0; i += 1) await new Promise<void>((r) => setTimeout(r, 25));
    expect(readies).toBe(1);
    expect(finals).toBe(0);
    expect(logs).not.toContain('reconnect_gave_up');
    expect(rs.isOpen()).toBe(true);
    rs.stop();
    await new Promise<void>((r) => setTimeout(r, 50));
    expect(finals).toBe(1);
  });

  it('gives up once the reconnect budget is spent and reports the final close once', async () => {
    const port = await reservedPort();
    const finals: Array<{ code: number; reason: string }> = [];
    const rs = new RollingSocket({
      url: `ws://127.0.0.1:${port}`,
      headers: {},
      rolloverMs: 60_000,
      reconnectBudgetMs: 400,
      isReady: (m) => m.type === 'connected',
      onFinalClose: (info) => finals.push(info),
    });
    rs.start();
    await new Promise<void>((r) => setTimeout(r, 1200));
    expect(finals).toEqual([{ code: 1006, reason: 'reconnect_gave_up', index: -1 }]);
    rs.stop(); // already reported: must not report a second time
    await new Promise<void>((r) => setTimeout(r, 50));
    expect(finals).toHaveLength(1);
  });

  /** `ready` goes out only for connections whose index is in `readyFor`; the rest stay silent. */
  async function selectiveServer(options: {
    readyFor: (n: number) => boolean;
    cutFirstAfterMs?: number;
    upgradeDelayMs?: (n: number) => number;
  }) {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    let count = 0;
    server.on('upgrade', (req, socket, head) => {
      const n = count++;
      const go = () => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, n));
      const delay = options.upgradeDelayMs?.(n) ?? 0;
      if (delay > 0) setTimeout(go, delay);
      else go();
    });
    wss.on('connection', (ws, n: number) => {
      if (options.readyFor(n)) ws.send(JSON.stringify({ type: 'connected' }));
      if (n === 0 && options.cutFirstAfterMs !== undefined) {
        const t = setTimeout(() => ws.terminate(), options.cutFirstAfterMs);
        ws.on('close', () => clearTimeout(t));
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
    return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, connections: () => count };
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it('terminates an opened-but-never-ready initial socket after connectTimeoutMs and reconnects', async () => {
    const { url, connections } = await selectiveServer({ readyFor: (n) => n >= 2 });
    const logs: string[] = [];
    let readies = 0;
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 60_000,
      connectTimeoutMs: 100,
      isReady: (m) => m.type === 'connected',
      onReady: () => {
        readies += 1;
      },
      onLog: (event) => logs.push(event),
    });
    rs.start();
    for (let i = 0; i < 200 && readies === 0; i += 1) await sleep(25);
    expect(readies).toBe(1);
    expect(logs.filter((e) => e === 'socket_connect_timeout')).toHaveLength(2);
    // nothing was ever promoted before: the first ready is 'initial', never a reconnect
    expect(rs.reconnects).toBe(0);
    expect(rs.rollovers).toBe(0);
    expect(rs.attachAttemptsFailed).toBe(2);
    expect(connections()).toBe(3);
    expect(rs.isOpen()).toBe(true);
    rs.stop();
    await sleep(50);
  });

  it('terminates a silent rollover socket, keeps the current one and schedules a rollover retry', async () => {
    const { url } = await selectiveServer({ readyFor: (n) => n === 0 });
    const logs: string[] = [];
    let finals = 0;
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 80,
      connectTimeoutMs: 100,
      isReady: (m) => m.type === 'connected',
      onLog: (event) => logs.push(event),
      onFinalClose: () => {
        finals += 1;
      },
    });
    rs.start();
    await sleep(450); // rollover opens at ~80ms, times out at ~180ms
    expect(logs).toContain('socket_connect_timeout');
    expect(logs).toContain('rollover_failed_retrying');
    expect(rs.unexpectedCloses).toBe(0);
    expect(rs.reconnects).toBe(0);
    expect(rs.rollovers).toBe(0); // no rollover ever became ready
    expect(rs.attachAttemptsFailed).toBeGreaterThanOrEqual(1);
    expect(rs.isOpen()).toBe(true); // the current socket was never touched
    expect(finals).toBe(0);
    rs.stop();
    await sleep(50);
    expect(finals).toBe(1);
  });

  it('caps one attempt by the remaining reconnect budget and gives up even with a long connectTimeoutMs', async () => {
    const { url } = await selectiveServer({ readyFor: () => false });
    const finals: Array<{ code: number; reason: string }> = [];
    const logs: string[] = [];
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 60_000,
      connectTimeoutMs: 10_000,
      reconnectBudgetMs: 300,
      isReady: (m) => m.type === 'connected',
      onLog: (event) => logs.push(event),
      onFinalClose: (info) => finals.push(info),
    });
    rs.start();
    await sleep(1000);
    expect(logs).toContain('socket_connect_timeout');
    expect(finals).toEqual([{ code: 1006, reason: 'reconnect_gave_up', index: -1 }]);
  });

  it('classifies at promote: a rollover attempt promoted after current was lost counts as reconnect', async () => {
    // socket 0 is cut at 200ms; the rollover socket (started at ~100ms) completes its handshake at ~350ms
    const { url } = await selectiveServer({
      readyFor: () => true,
      cutFirstAfterMs: 200,
      upgradeDelayMs: (n) => (n === 1 ? 250 : 0),
    });
    const opens: string[] = [];
    const readies: Array<{ reason: string; classification: string }> = [];
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 100,
      isReady: (m) => m.type === 'connected',
      onSocketOpen: (_ws, info) => opens.push(info.reason),
      onReady: (info) => readies.push({ reason: info.reason, classification: info.classification }),
    });
    rs.start();
    for (let i = 0; i < 200 && readies.length < 2; i += 1) await sleep(10);
    expect(opens.slice(0, 2)).toEqual(['initial', 'rollover']); // open reports only why it started
    expect(readies.slice(0, 2)).toEqual([
      { reason: 'initial', classification: 'initial' },
      { reason: 'rollover', classification: 'reconnect' }, // started as a rollover, current was lost
    ]);
    expect(rs.reconnects).toBe(1);
    expect(rs.rollovers).toBe(0);
    rs.stop();
    await sleep(50);
  });

  it('classifies at promote: a rollover attempt promoted without any loss counts as rollover', async () => {
    const { url } = await selectiveServer({ readyFor: () => true, upgradeDelayMs: (n) => (n === 1 ? 80 : 0) });
    const classes: string[] = [];
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 100,
      isReady: (m) => m.type === 'connected',
      onReady: (info) => classes.push(info.classification),
    });
    rs.start();
    for (let i = 0; i < 200 && classes.length < 2; i += 1) await sleep(10);
    expect(classes.slice(0, 2)).toEqual(['initial', 'rollover']);
    expect(rs.rollovers).toBe(1);
    expect(rs.reconnects).toBe(0);
    expect(rs.attachAttemptsFailed).toBe(0);
    rs.stop();
    await sleep(50);
  });

  it('classifies a socket that connects after the cut-off current as reconnect and counts it once', async () => {
    const url = await cuttingServer(120);
    const classes: string[] = [];
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 60_000,
      isReady: (m) => m.type === 'connected',
      onReady: (info) => classes.push(info.classification),
    });
    rs.start();
    for (let i = 0; i < 200 && classes.length < 2; i += 1) await sleep(10);
    expect(classes.slice(0, 2)).toEqual(['initial', 'reconnect']);
    expect(rs.reconnects).toBeGreaterThanOrEqual(1);
    expect(rs.rollovers).toBe(0);
    rs.stop();
    await sleep(50);
  });

  it('does not promote a pending rollover socket that gets ready after stop()', async () => {
    const { url } = await selectiveServer({ readyFor: () => true });
    const readies: number[] = [];
    let stopped = false;
    const rs: RollingSocket = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 50,
      isReady: (m) => m.type === 'connected',
      onSocketOpen: (_ws, info) => {
        if (info.reason === 'rollover' && !stopped) {
          stopped = true;
          rs.stop(); // the server's `connected` for this socket is already on its way
        }
      },
      onReady: (info) => readies.push(info.index),
    });
    rs.start();
    await sleep(400);
    expect(stopped).toBe(true);
    expect(readies).toEqual([0]);
    expect(rs.rollovers).toBe(0); // the pending socket was never promoted, nor re-armed after stop()
    expect(rs.attachAttemptsFailed).toBe(0); // closed by stop(), not a failed attempt
  });

  it('stop() during a connection gap reports the final close instead of hanging', async () => {
    const url = await cuttingServer(100);
    let finals = 0;
    const rs = new RollingSocket({
      url,
      headers: {},
      rolloverMs: 5000,
      isReady: (m) => m.type === 'connected',
      onFinalClose: () => {
        finals += 1;
      },
    });
    rs.start();
    await new Promise<void>((r) => setTimeout(r, 120)); // server cut at 100ms -> gap
    rs.stop();
    await new Promise<void>((r) => setTimeout(r, 150));
    expect(finals).toBe(1);
    expect(rs.isOpen()).toBe(false);
  });
});
