import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { FixedClock } from '../../../server/adapters/clock.js';
import { createApp } from '../../../server/app.js';
import {
  DocumentAlreadyExistsError,
  DocumentNotFoundError,
  MeteredDb,
  RequestMeter,
  WriteOnGetError,
  meterMiddleware,
} from '../../../server/lib/firestore.js';
import { InMemoryDb } from '../../../server/lib/inMemoryDb.js';

function setup(method: string): { inner: InMemoryDb; meter: RequestMeter; db: MeteredDb } {
  const inner = new InMemoryDb();
  const meter = new RequestMeter(method);
  return { inner, meter, db: new MeteredDb(inner, meter) };
}

async function serve(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('MeteredDb counts', () => {
  it('counts each read and write on a POST request', async () => {
    const { meter, db, inner } = setup('POST');
    await db.create('a/1', { v: 1 });
    await db.set('a/2', { v: 2 });
    await db.update('a/1', { v: 3 });
    await db.get('a/1');
    await db.get('a/missing');
    await db.delete('a/2');
    expect(meter.logFields()).toEqual({ fs_reads: 2, fs_writes: 4 });
    expect(inner.writes.map((w) => w.op)).toEqual(['create', 'set', 'update', 'delete']);
  });

  it('counts transaction reads and writes', async () => {
    const { meter, db, inner } = setup('POST');
    await inner.create('a/1', { v: 1 });
    inner.resetWrites();
    await db.runTransaction(async (tx) => {
      await tx.get('a/1');
      await tx.get('a/2');
      tx.update('a/1', { v: 2 });
      tx.create('a/2', { v: 1 });
      tx.set('a/3', { v: 1 });
    });
    expect(meter.logFields()).toEqual({ fs_reads: 2, fs_writes: 3 });
    expect(inner.writes).toHaveLength(3);
  });

  it('still counts an attempted write that the inner db rejects', async () => {
    const { meter, db } = setup('POST');
    await db.create('a/1', {});
    await expect(db.create('a/1', {})).rejects.toBeInstanceOf(DocumentAlreadyExistsError);
    await expect(db.update('a/none', {})).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(meter.fs_writes).toBe(3);
  });

  it('starts at zero', () => {
    expect(new RequestMeter('GET').logFields()).toEqual({ fs_reads: 0, fs_writes: 0 });
  });
});

describe('GET write blocking', () => {
  for (const method of ['GET', 'HEAD', 'get']) {
    it(`throws WriteOnGetError on ${method} before reaching the inner db, for every write kind`, async () => {
      const { meter, db, inner } = setup(method);
      await expect(db.create('a/1', {})).rejects.toBeInstanceOf(WriteOnGetError);
      await expect(db.set('a/1', {})).rejects.toBeInstanceOf(WriteOnGetError);
      await expect(db.update('a/1', {})).rejects.toBeInstanceOf(WriteOnGetError);
      await expect(db.delete('a/1')).rejects.toBeInstanceOf(WriteOnGetError);
      expect(inner.writes).toHaveLength(0);
      expect(inner.paths()).toEqual([]);
      expect(meter.fs_writes).toBe(0);
    });
  }

  it('still allows reads on GET and counts them', async () => {
    const { meter, db } = setup('GET');
    await expect(db.get('a/1')).resolves.toBeNull();
    expect(meter.logFields()).toEqual({ fs_reads: 1, fs_writes: 0 });
  });

  it('blocks writes inside a transaction on GET with zero inner writes', async () => {
    const { meter, db, inner } = setup('GET');
    for (const write of ['create', 'set', 'update'] as const) {
      await expect(
        db.runTransaction(async (tx) => {
          await tx.get('a/1');
          tx[write]('a/1', { v: 1 });
        }),
      ).rejects.toBeInstanceOf(WriteOnGetError);
    }
    expect(inner.writes).toHaveLength(0);
    expect(meter.logFields()).toEqual({ fs_reads: 3, fs_writes: 0 });
  });

  it('allows writes once the method is not GET', async () => {
    const { meter, db, inner } = setup('GET');
    meter.method = 'POST';
    await db.create('a/1', {});
    expect(inner.writes).toHaveLength(1);
  });
});

describe('InMemoryDb semantics used by tests', () => {
  it('fails create on an existing doc and update on a missing doc, leaving no write record', async () => {
    const db = new InMemoryDb();
    await db.create('a/1', { v: 1 });
    await expect(db.create('a/1', { v: 2 })).rejects.toBeInstanceOf(DocumentAlreadyExistsError);
    await expect(db.update('a/2', { v: 2 })).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(db.writes).toHaveLength(1);
    expect(db.peek('a/1')).toEqual({ v: 1 });
  });

  it('applies a transaction atomically and rejects reads after writes', async () => {
    const db = new InMemoryDb();
    await db.create('a/1', { v: 1 });
    db.resetWrites();
    await expect(
      db.runTransaction(async (tx) => {
        tx.set('a/2', { v: 1 });
        tx.update('a/missing', { v: 1 });
      }),
    ).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(db.peek('a/2')).toBeNull();
    expect(db.writes).toHaveLength(0);

    await expect(
      db.runTransaction(async (tx) => {
        tx.set('a/2', { v: 1 });
        await tx.get('a/1');
      }),
    ).rejects.toThrow(/reads to be executed before all writes/);
  });

  it('rejects collection paths and drops undefined fields', async () => {
    const db = new InMemoryDb();
    await expect(db.get('a')).rejects.toThrow(/invalid document path/);
    await db.set('a/1', { keep: 1, drop: undefined });
    expect(db.peek('a/1')).toEqual({ keep: 1 });
    expect(db.count('a')).toBe(1);
  });
});

describe('meterMiddleware', () => {
  function meteredApp(clock: FixedClock, lines: string[]): Express {
    const inner = new InMemoryDb();
    const app = express();
    app.use(meterMiddleware({ clock, sink: (line) => lines.push(line) }));
    const dbFor = (res: express.Response): MeteredDb => new MeteredDb(inner, res.locals.meter as RequestMeter);
    app.get('/read', async (_req, res) => {
      const db = dbFor(res);
      await db.get('a/1');
      await db.get('a/2');
      clock.advanceBy(7);
      res.json({ ok: true });
    });
    app.post('/write', async (_req, res) => {
      const db = dbFor(res);
      await db.set('a/1', { v: 1 });
      await db.get('a/1');
      res.status(201).json({ ok: true });
    });
    app.get('/bad-write', async (_req, res) => {
      try {
        await dbFor(res).set('a/1', { v: 1 });
        res.json({ ok: true });
      } catch (error) {
        res.status(500).json({ code: error instanceof WriteOnGetError ? error.code : 'OTHER' });
      }
    });
    return app;
  }

  it('logs exactly one line per request with fs_reads and fs_writes', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const lines: string[] = [];
    const server = await serve(meteredApp(clock, lines));
    try {
      await fetch(`${server.url}/read`);
      await vi.waitFor(() => expect(lines).toHaveLength(1));
      await fetch(`${server.url}/write`, { method: 'POST' });
      await vi.waitFor(() => expect(lines).toHaveLength(2));
      const badWrite = await fetch(`${server.url}/bad-write`);
      expect(badWrite.status).toBe(500);
      expect(await badWrite.json()).toEqual({ code: 'WRITE_ON_GET' });
      await vi.waitFor(() => expect(lines).toHaveLength(3));
    } finally {
      await server.close();
    }
    const [read, write, bad] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(read).toMatchObject({ stage: 'request', status: '200', latency_ms: 7, method: 'GET', path: '/read', fs_reads: 2, fs_writes: 0 });
    expect(write).toMatchObject({ stage: 'request', status: '201', method: 'POST', path: '/write', fs_reads: 1, fs_writes: 1 });
    expect(bad).toMatchObject({ stage: 'request', status: '500', method: 'GET', path: '/bad-write', fs_reads: 0, fs_writes: 0 });
    for (const line of lines) {
      expect(line).not.toContain('\n');
    }
  });

  it('logs the route template, not the raw path, and (unmatched) when no route matched', async () => {
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');
    const lines: string[] = [];
    const app = express();
    app.use(meterMiddleware({ clock, sink: (line) => lines.push(line) }));
    app.get('/users/:id/items', (_req, res) => res.json({ ok: true }));
    const server = await serve(app);
    try {
      await fetch(`${server.url}/users/jane.doe%40example.com/items`);
      await vi.waitFor(() => expect(lines).toHaveLength(1));
      await fetch(`${server.url}/nope/secret-123`);
      await vi.waitFor(() => expect(lines).toHaveLength(2));
    } finally {
      await server.close();
    }
    expect(JSON.parse(lines[0] as string)).toMatchObject({ status: '200', path: '/users/:id/items' });
    expect(JSON.parse(lines[1] as string)).toMatchObject({ status: '404', path: '(unmatched)' });
    expect(lines.join('\n')).not.toContain('jane');
    expect(lines.join('\n')).not.toContain('secret-123');
  });

  it('is opt-in on createApp and leaves /api/health unchanged', async () => {
    const lines: string[] = [];
    const clock = new FixedClock('2026-12-03T00:00:00.000Z');

    const plain = await serve(createApp({ version: 'v1' }));
    const plainBody = (await (await fetch(`${plain.url}/api/health`)).json()) as unknown;
    await plain.close();

    const metered = await serve(createApp({ version: 'v1', requestMeter: { clock, sink: (line) => lines.push(line) } }));
    const meteredBody = (await (await fetch(`${metered.url}/api/health`)).json()) as unknown;
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    await metered.close();

    expect(meteredBody).toEqual(plainBody);
    expect(plainBody).toEqual({ ok: true, status: 'ok', version: 'v1' });
    expect(JSON.parse(lines[0] as string)).toMatchObject({ stage: 'request', status: '200', method: 'GET', path: '/api/health', fs_reads: 0, fs_writes: 0 });
  });
});
