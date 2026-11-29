import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SEG_PART_MAX,
  SEG_PART_RAW_BYTES,
  createFeedSegStore,
  decryptSegment,
  encryptSegment,
  splitSegBlob,
} from '../server/lectureSegStore.ts';

const SECRET = 'unit-test-feed-secret-never-logged';
const head = (over: Record<string, unknown> = {}) => ({
  v: 1 as const,
  date: '2026-11-29',
  fp: 'a'.repeat(24),
  segKey: '3.1',
  textHash: 'b'.repeat(16),
  rate: 24000,
  samples: 3,
  ...over,
});
const NOW = Date.parse('2026-11-29T12:00:00+09:00');
const expectOf = { date: '2026-11-29', fp: 'a'.repeat(24), segKey: '3.1', textHash: 'b'.repeat(16) };

test('encryptSegment/decryptSegment round-trips and rejects any mismatch (fp, text hash, key, date, tamper)', () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0]);
  const blob = encryptSegment(SECRET, head(), pcm);
  assert.deepEqual(decryptSegment(SECRET, expectOf, blob)?.pcm, pcm);
  assert.equal(decryptSegment(SECRET, { ...expectOf, fp: 'c'.repeat(24) }, blob), null);
  assert.equal(decryptSegment(SECRET, { ...expectOf, segKey: '3.2' }, blob), null);
  assert.equal(decryptSegment(SECRET, { ...expectOf, date: '2026-11-30' }, blob), null);
  assert.equal(decryptSegment(SECRET, { ...expectOf, textHash: 'd'.repeat(16) }, blob), null);
  assert.equal(decryptSegment('other-secret', expectOf, blob), null);
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 20] ^= 0xff;
  assert.equal(decryptSegment(SECRET, expectOf, tampered), null);
  // header says 3 samples but the audio has 2: refuse
  const lying = encryptSegment(SECRET, head({ samples: 5 }), pcm);
  assert.equal(decryptSegment(SECRET, expectOf, lying), null);
});

test('splitSegBlob keeps every Firestore document under the rule limit (<= 800000 base64 chars)', () => {
  const blob = Buffer.alloc(SEG_PART_RAW_BYTES * 3 + 10, 7);
  const parts = splitSegBlob(blob);
  assert.equal(parts.length, 4);
  for (const p of parts) assert.ok(p.length <= 800_000);
  assert.deepEqual(Buffer.concat(parts.map((p) => Buffer.from(p, 'base64'))), blob);
});

function fakeFirestore(opts: { writeStatus?: number } = {}) {
  const docs = new Map<string, any>();
  const calls: Array<{ method: string; url: string }> = [];
  const fetchFn = (async (url: string, init?: any) => {
    const method = init?.method || 'GET';
    calls.push({ method, url });
    if (method === 'PATCH') {
      if (opts.writeStatus && opts.writeStatus !== 200) return new Response('{}', { status: opts.writeStatus });
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body.fields).sort(), ['data', 'n', 'updatedAt'], 'only the fields the rule allows');
      docs.set(url, body);
      return new Response('{}', { status: 200 });
    }
    const [base, query] = url.split('?');
    const d = docs.get(base);
    if (d && query?.includes('mask.fieldPaths=')) {
      const { data: _d, ...rest } = d.fields;
      return new Response(JSON.stringify({ fields: rest }), { status: 200 });
    }
    return d ? new Response(JSON.stringify(d), { status: 200 }) : new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { docs, calls, fetchFn };
}

test('store: put uploads the encrypted segment, prefetch restores it into the cache dir; wrong fp/text is a miss', async () => {
  const fs_ = fakeFirestore();
  const store = createFeedSegStore(SECRET, { fetchFn: fs_.fetchFn, now: () => NOW })!;
  assert.ok(store);
  const pcm = Buffer.alloc(24000 * 2 * 30, 5); // 30 s of audio, ~1.4 MB -> several parts
  const want = { slot: 4, segKey: '3.1', textHash: 'b'.repeat(16) };
  store.put('2026-11-29', 'a'.repeat(24), want, pcm, 24000);
  await store.flush(5000);
  const patched = fs_.calls.filter((c) => c.method === 'PATCH');
  assert.ok(patched.length >= 3 && patched.length <= SEG_PART_MAX);
  for (const c of patched) {
    assert.match(c.url, /\/feeds\/[0-9a-f]+\/seg\/4_[0-7]$/);
    assert.equal(c.url.includes('/days/'), false, 'no date in the path: slots are reused every day');
  }
  assert.match(patched[patched.length - 1].url, /seg\/4_0$/, 'part 0 is written last');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segstore-'));
  try {
    const fileFor = (w: { segKey: string; textHash: string }) => `${w.segKey}-${w.textHash}.pcm`;
    const n = await store.prefetch('2026-11-29', 'a'.repeat(24), [want], dir, fileFor);
    assert.equal(n, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, fileFor(want))), pcm);
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'segstore-'));
    assert.equal(await store.prefetch('2026-11-29', 'c'.repeat(24), [want], dir2, fileFor), 0, 'other plan (fp)');
    assert.equal(
      await store.prefetch('2026-11-29', 'a'.repeat(24), [{ ...want, textHash: 'e'.repeat(16) }], dir2, fileFor),
      0,
      'other text'
    );
    assert.equal(
      await store.prefetch('2026-11-30', 'a'.repeat(24), [want], dir2, fileFor),
      0,
      'the next day finds yesterday\'s blob in the same slot and rejects it (date is in the AAD)'
    );
    assert.equal(fs.readdirSync(dir2).length, 0);
    // yesterday's slot is turned away by the small probe: its data field is never downloaded
    const getsBefore = fs_.calls.filter((c) => c.method === 'GET').length;
    assert.equal(await store.prefetch('2026-11-30', 'a'.repeat(24), [want], dir2, fileFor), 0);
    const newGets = fs_.calls.slice(fs_.calls.length - (fs_.calls.filter((c) => c.method === 'GET').length - getsBefore));
    assert.ok(newGets.length >= 1 && newGets.every((c) => c.url.includes('mask.fieldPaths=')), 'stale slot: probe only');
    fs.rmSync(dir2, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: Firestore 403 (rules not deployed yet) switches the store off quietly, no secret or URL in the logs', async () => {
  const fs_ = fakeFirestore({ writeStatus: 403 });
  const logs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => logs.push(a.map(String).join(' '));
  try {
    const store = createFeedSegStore(SECRET, { fetchFn: fs_.fetchFn })!;
    const want = { slot: 0, segKey: '1', textHash: 'b'.repeat(16) };
    store.put('2026-11-29', 'a'.repeat(24), want, Buffer.alloc(1000), 24000);
    await store.flush(2000);
    const writes = fs_.calls.length;
    store.put('2026-11-29', 'a'.repeat(24), { ...want, slot: 1 }, Buffer.alloc(1000), 24000);
    await store.flush(2000);
    assert.equal(fs_.calls.length, writes, 'no more requests while switched off');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segstore-'));
    assert.equal(await store.prefetch('2026-11-29', 'a'.repeat(24), [want], dir, () => 'x.pcm'), 0);
    assert.equal(fs_.calls.length, writes);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally {
    console.warn = origWarn;
  }
  const all = logs.join('\n');
  assert.ok(!all.includes(SECRET));
  assert.ok(!/firestore\.googleapis|https?:\/\//i.test(all));
});

test('store: cancel drops queued uploads', async () => {
  const fs_ = fakeFirestore();
  const store = createFeedSegStore(SECRET, { fetchFn: fs_.fetchFn })!;
  for (let i = 0; i < 6; i++) {
    store.put('2026-11-29', 'a'.repeat(24), { slot: i, segKey: String(i), textHash: 'b'.repeat(16) }, Buffer.alloc(2000), 24000);
  }
  store.cancel();
  await store.flush(500);
  assert.ok(fs_.calls.filter((c) => c.method === 'PATCH').length < 6);
});

test('firestore.rules: seg/{sid} accepts only the fields and slot ids the store writes, and has no delete or user-wide access', () => {
  const rules = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'firestore.rules'), 'utf8');
  const i = rules.indexOf('match /seg/{sid}');
  assert.ok(i > 0, 'seg rule exists');
  const end = rules.indexOf('\n      }\n', i);
  const block = rules.slice(i, end);
  assert.match(block, /allow get:\s*if true;/);
  assert.match(block, /exists\(\/databases\/\$\(database\)\/documents\/feeds\/\$\(feedId\)\)/);
  assert.match(block, /hasOnly\(\['data',\s*'n',\s*'updatedAt'\]\)/);
  assert.ok(block.includes("sid.matches('^([0-9]|[1-5][0-9]|6[0-3])_[0-7]$')"), 'slot 0..63, part 0..7 only');
  assert.match(block, /size\(\) <= 800000/);
  // only the owner may delete; the login-less server never can
  const del = block.match(/allow delete:[^;]*;/);
  assert.ok(del && /isSingleAllowedUser\(/.test(del[0]), 'owner-only delete');
  // no date segment in the path: the seg rule sits beside /days/{date}, not inside it, so slots are reused daily
  const days = rules.indexOf('match /days/{date}');
  assert.ok(days > 0);
  const daysEnd = rules.indexOf('\n      }\n', rules.indexOf('match /audio/{n}', days) + 1);
  assert.ok(i > daysEnd, 'seg rule is outside the days block');
});

test('store: 3 probe errors (5xx) in a row switch the store off; an aborted job never does', async () => {
  const bad = (async () => new Response('x', { status: 503 })) as unknown as typeof fetch;
  let t = NOW;
  const store = createFeedSegStore(SECRET, { fetchFn: bad, now: () => t })!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segstore-'));
  try {
    const wants = [0, 1, 2, 3, 4, 5].map((slot) => ({ slot, segKey: String(slot), textHash: 'b'.repeat(16) }));
    const fileFor = (w: { segKey: string; textHash: string }) => `${w.segKey}-${w.textHash}.pcm`;
    const ac = new AbortController();
    ac.abort();
    assert.equal(await store.prefetch('2026-11-29', 'a'.repeat(24), wants, dir, fileFor, ac.signal), 0);
    // the aborted run must not have counted as probe errors: two more errors are still tolerated
    let gets = 0;
    const counting = (async () => { gets += 1; return new Response('x', { status: 503 }); }) as unknown as typeof fetch;
    const s2 = createFeedSegStore(SECRET, { fetchFn: counting, now: () => t })!;
    await s2.prefetch('2026-11-29', 'a'.repeat(24), wants, dir, fileFor);
    assert.ok(gets >= 3 && gets < 6, `stopped after the third error: ${gets} probes`);
    const before = gets;
    await s2.prefetch('2026-11-29', 'a'.repeat(24), wants, dir, fileFor);
    assert.equal(gets, before, 'off for 30 minutes: no more requests');
    t += 31 * 60_000;
    await s2.prefetch('2026-11-29', 'a'.repeat(24), wants, dir, fileFor);
    assert.ok(gets > before, 'back on after 30 minutes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
