import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { fetchWsTicket } = await import('../src/services/api/wsTicket.ts');

const jsonRes = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as any;

test('fetchWsTicket: POSTs /api/ws-ticket and returns the ticket', async () => {
  let seen: any = null;
  const t = await fetchWsTicket({
    fetcher: (async (input: string, init: any) => {
      seen = { input, method: init.method, hasSignal: !!init.signal };
      return jsonRes(200, { ok: true, ticket: 'tkt-1', expiresInSec: 30 });
    }) as any,
  });
  assert.equal(t, 'tkt-1');
  assert.deepEqual(seen, { input: '/api/ws-ticket', method: 'POST', hasSignal: true });
});

test('fetchWsTicket: any failure resolves null (caller falls back to ?token=), never throws', async () => {
  const cases: Array<() => Promise<any>> = [
    async () => jsonRes(401, { ok: false }),
    async () => jsonRes(500, {}),
    async () => jsonRes(200, { ok: true }),
    async () => jsonRes(200, { ok: false, ticket: 'x' }),
    async () => jsonRes(200, { ok: true, ticket: '' }),
    async () => jsonRes(200, { ok: true, ticket: 7 }),
    async () => { throw new Error('로그인이 필요합니다.'); },
    async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }) as any,
  ];
  for (const c of cases) assert.equal(await fetchWsTicket({ fetcher: c as any }), null);
});

test('fetchWsTicket: a stuck request is cut off after timeoutMs and aborted', async () => {
  let aborted = false;
  const t0 = Date.now();
  const t = await fetchWsTicket({
    timeoutMs: 30,
    fetcher: ((_: string, init: any) =>
      new Promise(() => {
        init.signal.addEventListener('abort', () => { aborted = true; });
      })) as any,
  });
  assert.equal(t, null);
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 1000);
});

test('providers: both ask for a ticket first (fresh per connection), use ?ticket=, and keep ?token= only as the fallback', () => {
  const live = fs.readFileSync('src/services/providers/geminiLiveProvider.ts', 'utf8');
  const poc = fs.readFileSync('src/services/providers/cascadePocProvider.ts', 'utf8');
  for (const [name, src] of [['live', live], ['poc', poc]] as const) {
    assert.match(src, /fetchWsTicket\(/, `${name}: requests a ticket`);
    assert.match(src, /ticket=\$\{encodeURIComponent\(ticket\)\}/, `${name}: ?ticket=`);
    assert.match(src, /token=\$\{encodeURIComponent\(idToken\)\}/, `${name}: ?token= fallback kept`);
    assert.match(src, /if \(!ticket\) \{/, `${name}: ID token fetched only when there is no ticket`);
  }
  // The ticket request sits inside the per-connection function, so every reconnect gets a new one.
  assert.match(live, /private async connectViaServerProxy\(\)[\s\S]*?fetchWsTicket\(\)/);
  assert.match(poc, /private async openSocket\([\s\S]*?fetchWsTicket\(/);
});
