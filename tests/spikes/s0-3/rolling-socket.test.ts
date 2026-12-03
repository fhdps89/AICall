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
    expect(rs.isReady()).toBe(true);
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
    expect(rs.isReady()).toBe(false);
  });
});
