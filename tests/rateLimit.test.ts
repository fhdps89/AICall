import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import {
  RATE_LIMITS,
  checkLiveSessionStart,
  checkFeedIp,
  feedIpLimit,
  createFeedMissCache,
  isTtsTextTooLong,
  TTS_MAX_TEXT_CHARS,
} from '../server/rateLimit.ts';
import { loadFeedForRoute, FeedBackupUnavailableError } from '../server/feed.ts';

let uidSeq = 0;
const freshUid = () => `rl_test_${process.pid}_${uidSeq++}`;
const sid = (n: number) => `attempt-${String(n).padStart(8, '0')}`;

function fakeRes() {
  const out: { status: number | null; headers: Record<string, string>; json: unknown; send: unknown } = {
    status: null,
    headers: {},
    json: undefined,
    send: undefined,
  };
  const res = {
    set(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
      return res;
    },
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.json = body;
      return res;
    },
    send(body: unknown) {
      out.send = body;
      return res;
    },
  };
  return { res, out };
}

// ---- CL-08: /api/gemini/token counts a Live session start ----

test('checkLiveSessionStart: the daily cap of 60 applies to token starts, the 61st is refused', () => {
  const uid = freshUid();
  const t0 = 1_000_000;
  for (let i = 0; i < RATE_LIMITS.DAILY_LIVE_SESSIONS; i++) {
    assert.equal(checkLiveSessionStart(uid, sid(i), t0 + i * 120_000).ok, true, `start ${i + 1}`);
  }
  const over = checkLiveSessionStart(uid, sid(999), t0 + 61 * 120_000);
  assert.equal(over.ok, false);
  if (!over.ok) assert.ok(over.retryAfterSec > 0);
});

test('checkLiveSessionStart: the proxy fallback right after the token (same sessionId, within 60 s) is not charged twice', () => {
  const uid = freshUid();
  const t0 = 5_000_000;
  // 59 other starts, then one attempt = token + proxy fallback
  for (let i = 0; i < RATE_LIMITS.DAILY_LIVE_SESSIONS - 1; i++) {
    assert.equal(checkLiveSessionStart(uid, sid(i), t0 + i * 100_000).ok, true);
  }
  const tNow = t0 + 70 * 100_000;
  assert.equal(checkLiveSessionStart(uid, 'attempt-fallback', tNow).ok, true); // token: the 60th
  assert.equal(checkLiveSessionStart(uid, 'attempt-fallback', tNow + 2_000).ok, true); // WS fallback: free
  assert.equal(checkLiveSessionStart(uid, 'attempt-fallback', tNow + 59_000).ok, true); // still inside 60 s
  // a different attempt is a new start and the cap is reached
  assert.equal(checkLiveSessionStart(uid, 'attempt-another', tNow + 3_000).ok, false);
});

test('checkLiveSessionStart: the same sessionId after 60 s is a new start; no or malformed sessionId is always charged', () => {
  const uid = freshUid();
  const t0 = 9_000_000;
  for (let i = 0; i < RATE_LIMITS.DAILY_LIVE_SESSIONS - 3; i++) assert.equal(checkLiveSessionStart(uid, sid(i), t0 + i).ok, true);
  assert.equal(checkLiveSessionStart(uid, 'attempt-A1234', t0 + 1000).ok, true); // 58th
  assert.equal(checkLiveSessionStart(uid, 'attempt-A1234', t0 + 1000 + RATE_LIMITS.LIVE_SESSION_DEDUPE_MS).ok, true); // 59th (charged again)
  assert.equal(checkLiveSessionStart(uid, undefined, t0 + 70_000).ok, true); // 60th
  assert.equal(checkLiveSessionStart(uid, undefined, t0 + 71_000).ok, false); // no sid: charged, over the cap
  assert.equal(checkLiveSessionStart(uid, 'bad id!', t0 + 72_000).ok, false); // malformed sid is not a free pass
});

test('checkLiveSessionStart: a refused start does not remember its sessionId', () => {
  const uid = freshUid();
  const t0 = 20_000_000;
  for (let i = 0; i < RATE_LIMITS.DAILY_LIVE_SESSIONS; i++) assert.equal(checkLiveSessionStart(uid, sid(i), t0 + i * 61_000).ok, true);
  const tNow = t0 + 100 * 61_000;
  assert.equal(checkLiveSessionStart(uid, 'attempt-refused', tNow).ok, false);
  assert.equal(checkLiveSessionStart(uid, 'attempt-refused', tNow + 1000).ok, false); // still refused, not waved through
});

// ---- DL-05: /feed/* per-IP limit and the "no such secret" cache ----

test('checkFeedIp: 30 requests a minute per IP, the 31st gets 429 data, other IPs and the next minute are fine', () => {
  const ip = `203.0.113.${(process.pid % 200) + 1}`;
  const t0 = 50_000_000;
  for (let i = 0; i < RATE_LIMITS.FEED_PER_MINUTE_PER_IP; i++) assert.equal(checkFeedIp(ip, t0 + i * 100).ok, true, `req ${i + 1}`);
  const over = checkFeedIp(ip, t0 + 5_000);
  assert.equal(over.ok, false);
  if (!over.ok) assert.ok(over.retryAfterSec >= 1 && over.retryAfterSec <= 60);
  assert.equal(checkFeedIp('198.51.100.9', t0 + 5_000).ok, true);
  assert.equal(checkFeedIp(ip, t0 + 61_000).ok, true);
});

test('feedIpLimit middleware: passes under the limit, answers 429 + Retry-After over it, never touches the body', () => {
  const ip = '192.0.2.77';
  let nexts = 0;
  for (let i = 0; i < RATE_LIMITS.FEED_PER_MINUTE_PER_IP; i++) {
    const { res } = fakeRes();
    feedIpLimit({ ip } as any, res as any, () => {
      nexts += 1;
    });
  }
  assert.equal(nexts, RATE_LIMITS.FEED_PER_MINUTE_PER_IP);
  const { res, out } = fakeRes();
  feedIpLimit({ ip } as any, res as any, () => {
    nexts += 1;
  });
  assert.equal(nexts, RATE_LIMITS.FEED_PER_MINUTE_PER_IP);
  assert.equal(out.status, 429);
  assert.ok(Number(out.headers['retry-after']) >= 1);
  assert.deepEqual(out.json, { ok: false, error: 'RATE_LIMITED' });
});

test('feed miss cache: remembers a missing secret for 3 minutes, delete() forgets it, size is bounded', () => {
  const cache = createFeedMissCache();
  const secret = 'm'.repeat(48);
  const t0 = 1_000;
  assert.equal(cache.has(secret, t0), false);
  cache.add(secret, t0);
  assert.equal(cache.has(secret, t0 + RATE_LIMITS.FEED_MISS_TTL_MS - 1), true);
  assert.equal(cache.has(secret, t0 + RATE_LIMITS.FEED_MISS_TTL_MS), false);
  assert.equal(RATE_LIMITS.FEED_MISS_TTL_MS, 3 * 60_000);
  cache.add(secret, t0);
  cache.delete(secret);
  assert.equal(cache.has(secret, t0), false);
  const small = createFeedMissCache(60_000, 3);
  for (let i = 0; i < 10; i++) small.add(`k${i}`.padEnd(48, 'x'), t0);
  assert.equal(small.size(), 3);
});

test('loadFeedForRoute + miss cache: a missing secret hits Firestore once per 3 minutes; 503 and bad secrets are not cached', async () => {
  const cache = createFeedMissCache();
  const secret = 'z'.repeat(48);
  let loads = 0;
  const run = async (loadFeed: () => Promise<any>, now: number, s = secret) => {
    const { res, out } = fakeRes();
    const st = await loadFeedForRoute(s, res as any, { loadFeed, missCache: cache, now });
    return { st, out };
  };
  const miss = async () => {
    loads += 1;
    return null;
  };
  const t0 = 10_000_000;
  const a = await run(miss, t0);
  assert.equal(a.st, null);
  assert.equal(a.out.status, 404);
  const b = await run(miss, t0 + 1000);
  assert.equal(b.out.status, 404);
  assert.equal(b.out.send, 'Not found');
  assert.equal(loads, 1, 'second request answered from memory');
  await run(miss, t0 + RATE_LIMITS.FEED_MISS_TTL_MS + 1);
  assert.equal(loads, 2, 'after 3 minutes it asks again');

  // a Firestore failure is not a miss
  const other = 'y'.repeat(48);
  const down = async () => {
    throw new FeedBackupUnavailableError();
  };
  const r503 = await run(down, t0, other);
  assert.equal(r503.out.status, 503);
  let found = 0;
  const ok = async () => {
    found += 1;
    return { uid: 'u', secret: other } as any;
  };
  const after = await run(ok, t0 + 1, other);
  assert.equal(found, 1, 'the 503 did not poison the cache');
  assert.equal(after.out.status, null);

  // a secret of the wrong shape never reaches Firestore anyway and does not fill the cache
  const before = cache.size();
  await run(miss, t0, 'short');
  assert.equal(cache.size(), before);

  // synced meanwhile: delete() makes the next request look again
  cache.delete(secret);
  let looked = 0;
  await run(async () => {
    looked += 1;
    return { uid: 'u', secret } as any;
  }, t0 + RATE_LIMITS.FEED_MISS_TTL_MS + 2);
  assert.equal(looked, 1);
});

// ---- CL-20 ----

test('isTtsTextTooLong: 500 chars pass, 501 do not', () => {
  assert.equal(TTS_MAX_TEXT_CHARS, 500);
  assert.equal(isTtsTextTooLong('a'.repeat(500)), false);
  assert.equal(isTtsTextTooLong('a'.repeat(501)), true);
  assert.equal(isTtsTextTooLong('가'.repeat(501)), true);
});

// ---- wiring in server.ts (the file starts a listener, so it is read, not imported) ----

test('server.ts wiring: every /feed route has the IP limit, token counts a Live start, tts checks the length', () => {
  const src = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  const feedRoutes = src.split('\n').filter((l) => /^app\.(get|post)\(\s*\[?'\/feed\//.test(l));
  assert.equal(feedRoutes.length, 4, 'today/today.json, delivered, diag.json, audio');
  for (const l of feedRoutes) assert.match(l, /feedIpLimit/, l);
  const handlers = src.split('\n').filter((l) => /^app\.(get|post|use)\(.*'\/feed/.test(l)).length;
  assert.equal(handlers, feedRoutes.length, 'no /feed route outside the list above');
  // every call of the route loader passes the miss cache
  const loads = src.split('\n').filter((l) => l.includes('loadFeedForRoute(') && !l.startsWith('import'));
  assert.ok(loads.length >= 3);
  for (const l of loads) assert.match(l, /missCache: feedMissCache/);
  assert.match(src, /handleFeedDelivered\(.*missCache: feedMissCache/);

  const token = src.slice(src.indexOf("app.post('/api/gemini/token'"), src.indexOf("app.post('/api/gemini/tts'"));
  assert.match(token, /checkLiveSessionStart\(res\.locals\.user\.uid as string, req\.body\?\.sessionId\)/);
  assert.ok(token.indexOf('checkLiveSessionStart') < token.indexOf('authTokens.create'), 'counted before a token is issued');

  const tts = src.slice(src.indexOf("app.post('/api/gemini/tts'"), src.indexOf("app.post('/api/gemini/tts'") + 1500);
  assert.match(tts, /isTtsTextTooLong\(text\)/);
});
