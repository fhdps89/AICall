import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  WS_TICKET_MAX,
  WS_TICKET_TTL_MS,
  authenticateWsUpgrade,
  consumeWsTicket,
  issueWsTicket,
  resetWsTicketsForTest,
  wsTicketCountForTest,
} from '../server/wsTicket.ts';

const T0 = Date.parse('2026-11-29T05:00:00+09:00');

test('ws ticket: random, 30 s, single use (second use is rejected)', () => {
  resetWsTicketsForTest();
  const a = issueWsTicket('uid-a', 'idtok-a', T0);
  const b = issueWsTicket('uid-a', 'idtok-a', T0);
  assert.equal(a.expiresInSec, 30);
  assert.equal(WS_TICKET_TTL_MS, 30_000);
  assert.notEqual(a.ticket, b.ticket);
  assert.match(a.ticket, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');

  assert.deepEqual(consumeWsTicket(a.ticket, T0 + 1000), { uid: 'uid-a', idToken: 'idtok-a' });
  assert.equal(consumeWsTicket(a.ticket, T0 + 1000), null, 'reuse is rejected');
  assert.equal(consumeWsTicket(a.ticket, T0 + 2000), null);
  assert.ok(consumeWsTicket(b.ticket, T0 + 2000), 'another ticket is unaffected');
});

test('ws ticket: expires at 30 s, and an expired ticket is deleted when it is tried', () => {
  resetWsTicketsForTest();
  const ok = issueWsTicket('u', 't', T0);
  const late = issueWsTicket('u', 't', T0);
  assert.ok(consumeWsTicket(ok.ticket, T0 + WS_TICKET_TTL_MS - 1));
  assert.equal(consumeWsTicket(late.ticket, T0 + WS_TICKET_TTL_MS), null);
  assert.equal(consumeWsTicket(late.ticket, T0), null, 'gone even if the clock went back');
});

test('ws ticket: bound to the uid it was issued for; unknown, empty and non-string tickets are rejected', () => {
  resetWsTicketsForTest();
  const a = issueWsTicket('uid-a', 'tok-a', T0);
  const b = issueWsTicket('uid-b', 'tok-b', T0);
  assert.equal(consumeWsTicket(b.ticket, T0)?.uid, 'uid-b');
  assert.equal(consumeWsTicket(a.ticket, T0)?.uid, 'uid-a');
  for (const bad of ['', 'nope', `${a.ticket}x`, a.ticket.slice(1), undefined, null, 42, {}, ['x']]) {
    assert.equal(consumeWsTicket(bad as any, T0), null);
  }
});

test('ws ticket: expired entries are purged on issue and the map stays bounded', () => {
  resetWsTicketsForTest();
  for (let i = 0; i < 5; i++) issueWsTicket('u', 't', T0);
  assert.equal(wsTicketCountForTest(), 5);
  issueWsTicket('u', 't', T0 + WS_TICKET_TTL_MS + 1);
  assert.equal(wsTicketCountForTest(), 1, 'the five expired ones were cleaned');

  resetWsTicketsForTest();
  const first = issueWsTicket('u', 't', T0);
  for (let i = 0; i < WS_TICKET_MAX + 10; i++) issueWsTicket('u', 't', T0);
  assert.ok(wsTicketCountForTest() <= WS_TICKET_MAX);
  assert.equal(consumeWsTicket(first.ticket, T0), null, 'the oldest was dropped first');
});

const verifyOk = async (token: string) => {
  if (token !== 'good-token') throw new Error('bad token');
  return { uid: 'uid-token' };
};

test('upgrade auth: ?ticket= is used and consumed; the ticket owner is the uid', async () => {
  resetWsTicketsForTest();
  const { ticket } = issueWsTicket('uid-a', 'idtok-a');
  const out = await authenticateWsUpgrade(`/api/gemini/live?ticket=${ticket}`, { verifyIdToken: verifyOk });
  assert.deepEqual(out, { uid: 'uid-a', idToken: 'idtok-a' });
  await assert.rejects(
    () => authenticateWsUpgrade(`/api/gemini/live?ticket=${ticket}`, { verifyIdToken: verifyOk }),
    /invalid ws ticket/,
    'second upgrade with the same ticket'
  );
});

test('upgrade auth: expired, unknown and empty tickets are rejected, and never fall through to ?token=', async () => {
  resetWsTicketsForTest();
  const old = issueWsTicket('uid-a', 'idtok-a', T0);
  await assert.rejects(
    () => authenticateWsUpgrade(`/live?ticket=${old.ticket}`, { verifyIdToken: verifyOk, now: T0 + WS_TICKET_TTL_MS }),
    /invalid ws ticket/
  );
  await assert.rejects(() => authenticateWsUpgrade('/live?ticket=unknown', { verifyIdToken: verifyOk }), /invalid ws ticket/);
  await assert.rejects(() => authenticateWsUpgrade('/live?ticket=', { verifyIdToken: verifyOk }), /invalid ws ticket/);
  await assert.rejects(
    () => authenticateWsUpgrade('/live?ticket=unknown&token=good-token', { verifyIdToken: verifyOk }),
    /invalid ws ticket/,
    'a bad ticket is final even with a valid token riding along'
  );
});

test('upgrade auth: the old ?token= still works during the transition, and a bad or missing token is rejected', async () => {
  resetWsTicketsForTest();
  assert.deepEqual(await authenticateWsUpgrade('/live?token=good-token', { verifyIdToken: verifyOk }), {
    uid: 'uid-token',
    idToken: 'good-token',
  });
  await assert.rejects(() => authenticateWsUpgrade('/live?token=bad', { verifyIdToken: verifyOk }), /bad token/);
  await assert.rejects(() => authenticateWsUpgrade('/live', { verifyIdToken: verifyOk }), /bad token/);
});

test('wiring: POST /api/ws-ticket is behind requireAuth; the upgrade goes through authenticateWsUpgrade; no raw token read remains', () => {
  const src = fs.readFileSync('server.ts', 'utf8');
  assert.match(src, /app\.post\('\/api\/ws-ticket', requireAuth,/);
  assert.match(src, /authenticateWsUpgrade\(request\.url \|\| '\/', \{ verifyIdToken: verifyFirebaseIdToken \}\)/);
  assert.ok(!/searchParams\.get\('token'\)/.test(src), 'server.ts no longer reads ?token= itself');
  assert.match(src, /ensureUserGeminiKey\(user\.idToken, user\.uid\)/);
});
