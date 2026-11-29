import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import { buildFeedDiag, type FeedSyncState } from '../server/feed.ts';
import {
  DATA_DIR,
  lectureRebuildInFlight,
  readLectureState,
  startLectureAudioRebuild,
  startLectureJob,
  type LectureMistakeInput,
  type LectureScriptItem,
  type LecturePcm,
} from '../server/lecture.ts';
import { wavFromPcm, type LectureEncodeFn } from '../server/lectureAudioEncode.ts';
import {
  GEN_LEASE_STALE_MS,
  LECTURE_DAILY_CALLS_PER_GEN,
  LECTURE_DAILY_REBUILD_CAP_DEFAULT,
  acquireGenSlot,
  applyGenRelease,
  applyGenRenew,
  decideGenAcquire,
  genFailStreak,
  lectureDailyGenCap,
  lectureDailyRebuildCap,
  peekGenGate,
  sanitizeGenControl,
  type GenAcquireReq,
  type GenControl,
  type GenRemote,
} from '../server/lectureGenGuard.ts';
import { cooldownMsFor } from '../server/lectureAudioError.ts';

const ai = {} as GoogleGenAI;
const DATE = '2026-11-26';
const T0 = Date.parse('2026-11-26T22:30:00.000Z'); // 07:30 KST

function uidFor(name: string): string {
  return `test_capredesign_${name}_${process.pid}`;
}
function cleanup(uid: string) {
  fs.rmSync(path.join(DATA_DIR, 'lectures', uid), { recursive: true, force: true });
}
function userDir(uid: string): string {
  return path.join(DATA_DIR, 'lectures', uid);
}
function inputs(): LectureMistakeInput[] {
  return [
    { id: 'm1', myPhrase: 'I go yesterday', naturalPhrase: 'I went yesterday', createdAt: '2026-11-26T00:00:00.000Z' },
  ];
}
function items(): LectureScriptItem[] {
  return [
    {
      mistakeId: 'm1',
      kind: 'new',
      myPhrase: 'I go yesterday',
      naturalPhrase: 'I went yesterday',
      explanation: '과거 시제를 써야 해요.',
      dialogue: [{ speaker: 'Coach', line: 'I went yesterday.' }],
      meaningKo: '나는 어제 갔다',
      answerEnglish: 'I went yesterday',
    },
  ];
}
function silentPcm(sec = 0.2): LecturePcm {
  return { data: Buffer.alloc(Math.round(24000 * sec) * 2), rate: 24000 };
}
const wavEncode: LectureEncodeFn = async (pcm, rate) => ({
  ext: 'wav',
  mime: 'audio/wav',
  buffer: wavFromPcm(pcm, rate),
});
const stepTimeout = () => Object.assign(new Error('lecture TTS timed out'), { name: 'TimeoutError' });

function req(over: Partial<GenAcquireReq> = {}): GenAcquireReq {
  return {
    owner: 'owner-A',
    token: 'tok-A',
    kind: 'job',
    ttlMs: 15 * 60_000 + 60_000,
    cap: 2,
    now: T0,
    ignoreCooldown: false,
    ...over,
  };
}

function readGenFile(uid: string): GenControl {
  return JSON.parse(fs.readFileSync(path.join(userDir(uid), `${DATE}.gen.json`), 'utf8'));
}

async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

/** In-memory stand-in for the Firestore CAS doc, including the heartbeat. */
function memoryRemote(initial?: GenControl) {
  let gc: GenControl = initial ? { ...initial } : { genCount: 0 };
  const remote: GenRemote = {
    async acquire(_d, r) {
      const d = decideGenAcquire(gc, r);
      if (!d.ok) return { ok: false, skip: d.skip, gc };
      gc = d.next;
      return { ok: true, gc };
    },
    async release(_d, rel) {
      gc = applyGenRelease(gc, rel);
    },
    async renew(_d, r) {
      const res = applyGenRenew(gc, r);
      if (!res.ok) return 'lost';
      if (res.write) gc = res.next;
      return 'ok';
    },
  };
  return { remote, get: () => gc, set: (g: GenControl) => { gc = g; } };
}

// ---------------------------------------------------------------------------------------------
// Cooldown ladder (11/29: one STEP_TIMEOUT used to park the lecture for 30 minutes)
// ---------------------------------------------------------------------------------------------

test('cooldown ladder: transient failures retry after 30 s, then 5 min, then 30 min; permanent ones keep 6 h', () => {
  assert.equal(cooldownMsFor('STEP_TIMEOUT', { failStreak: 1 }), 30_000);
  assert.equal(cooldownMsFor('STEP_TIMEOUT', { failStreak: 2 }), 300_000);
  assert.equal(cooldownMsFor('STEP_TIMEOUT', { failStreak: 3 }), 1_800_000);
  assert.equal(cooldownMsFor('STEP_TIMEOUT', { failStreak: 9 }), 1_800_000);
  assert.equal(cooldownMsFor('UNAVAILABLE'), 30_000, 'default streak is the first failure');
  assert.equal(cooldownMsFor('NETWORK', { failStreak: 2 }), 300_000);
  // per-minute 429: server hint clamped to 1–5 min, default 2 min, long once it keeps failing
  assert.equal(cooldownMsFor('QUOTA', { retryDelaySec: 45 }), 60_000);
  assert.equal(cooldownMsFor('QUOTA', { retryDelaySec: 90 }), 90_000);
  assert.equal(cooldownMsFor('QUOTA', { retryDelaySec: 3600 }), 300_000);
  assert.equal(cooldownMsFor('QUOTA'), 120_000);
  assert.equal(cooldownMsFor('QUOTA', { failStreak: 3 }), 1_800_000);
  for (const code of ['QUOTA_DAILY', 'AUTH', 'MODEL_NOT_FOUND', 'BAD_REQUEST'] as const) {
    assert.equal(cooldownMsFor(code, { failStreak: 1 }), 6 * 3_600_000, code);
  }
  for (const code of ['REBUILD_TIMEOUT', 'DISK', 'FIT_NO_CONVERGE'] as const) {
    assert.equal(cooldownMsFor(code, { failStreak: 1 }), 1_800_000, code);
  }
});

// ---------------------------------------------------------------------------------------------
// 11/26: transient TTS failures used up the whole day's cap
// ---------------------------------------------------------------------------------------------

test('11/26: audio rebuilds after a failed job do not consume the script cap; the cap still stops new scripts', () => {
  let gc: GenControl = { genCount: 0 };
  // job #1 (script + TTS) fails after billable calls
  let d = decideGenAcquire(gc, req({ kind: 'job', token: 'j1' }));
  assert.ok(d.ok);
  if (d.ok) gc = applyGenRelease(d.next, { token: 'j1', kind: 'job', calls: 15, refund: false, success: false, failed: true });
  assert.equal(gc.genCount, 1);
  // five retries (rebuilds) that each fail after billable calls
  for (let i = 0; i < 5; i += 1) {
    const r = decideGenAcquire(gc, req({ kind: 'rebuild', token: `r${i}`, now: T0 + (i + 1) * 60_000 }));
    assert.ok(r.ok, `rebuild ${i} must be allowed (genCount ${gc.genCount})`);
    if (r.ok) gc = applyGenRelease(r.next, { token: `r${i}`, kind: 'rebuild', calls: 4, refund: false, success: false, failed: true });
  }
  assert.equal(gc.genCount, 1, 'rebuilds never touch the script counter');
  assert.equal(gc.rebuildCount, 5);
  assert.equal(gc.failStreak, 6);
  // a second new script is still allowed (cap 2) and the third is not (cost protection kept)
  const j2 = decideGenAcquire(gc, req({ kind: 'job', token: 'j2', now: T0 + 3_600_000 }));
  assert.ok(j2.ok);
  if (j2.ok) gc = applyGenRelease(j2.next, { token: 'j2', kind: 'job', calls: 10, refund: false, success: true });
  assert.equal(gc.genCount, 2);
  assert.equal(gc.failStreak, undefined, 'success resets the streak');
  const j3 = decideGenAcquire(gc, req({ kind: 'job', token: 'j3', now: T0 + 7_200_000 }));
  assert.equal(j3.ok, false);
  if (!j3.ok) assert.equal(j3.skip.reason, 'daily_cap');
});

test('cost backstops: rebuild cap, daily billable-call budget, and refunds go back to the right counter', () => {
  let gc: GenControl = { genCount: 0, rebuildCount: LECTURE_DAILY_REBUILD_CAP_DEFAULT };
  const capped = decideGenAcquire(gc, req({ kind: 'rebuild' }));
  assert.equal(capped.ok, false);
  if (!capped.ok) assert.equal(capped.skip.reason, 'daily_cap');
  // …while a new script is unaffected by the rebuild counter
  assert.ok(decideGenAcquire(gc, req({ kind: 'job' })).ok);

  // call budget = cap × 40 stops both kinds even when the counters are low (11/25 runaway shape)
  const budget = 2 * LECTURE_DAILY_CALLS_PER_GEN;
  gc = { genCount: 1, rebuildCount: 1, callCount: budget };
  for (const kind of ['job', 'rebuild'] as const) {
    const r = decideGenAcquire(gc, req({ kind }));
    assert.equal(r.ok, false, kind);
    if (!r.ok) assert.equal(r.skip.reason, 'daily_cap');
  }
  assert.ok(decideGenAcquire({ ...gc, callCount: budget - 1 }, req({ kind: 'rebuild' })).ok);

  // refund of an unused rebuild returns the rebuild counter, not the script counter
  const acq = decideGenAcquire({ genCount: 1 }, req({ kind: 'rebuild', token: 'rr' }));
  assert.ok(acq.ok);
  if (acq.ok) {
    assert.equal(acq.next.rebuildCount, 1);
    const rel = applyGenRelease(acq.next, { token: 'rr', kind: 'rebuild', refund: true, success: false });
    assert.equal(rel.genCount, 1);
    assert.equal(rel.rebuildCount, undefined);
  }
  // sanitize keeps the new counters and clamps garbage
  assert.deepEqual(
    sanitizeGenControl({ genCount: 1, rebuildCount: 3.9, callCount: -4, failStreak: 'x' }),
    { genCount: 1, rebuildCount: 3 }
  );
});

test('11/26 end to end: a STEP_TIMEOUT job then repeated timed-out rebuilds never use up LECTURE_DAILY_GEN_CAP and recover', async () => {
  const uid = uidFor('e2e_1126');
  const synth = { fail: true, calls: 0 };
  const synthesizeFn = async () => {
    synth.calls += 1;
    if (synth.fail) throw stepTimeout();
    return silentPcm();
  };
  const run = async (): Promise<ReturnType<typeof readLectureState>> => {
    const before = readLectureState(uid, DATE);
    if (before?.status === 'ready') {
      // after a failed rebuild the lecture stays 'ready' with missing audio; the feed retries via rebuild
      startLectureAudioRebuild(ai, uid, DATE, undefined, { synthesizeFn, encodeFn: wavEncode, ignoreCooldown: true });
      await lectureRebuildInFlight(uid, DATE);
      return readLectureState(uid, DATE);
    }
    const st = startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: '캡 재설계', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn,
      encodeFn: wavEncode,
      ignoreCooldown: true,
    });
    if (st.audioStatus === 'rebuilding') await lectureRebuildInFlight(uid, DATE);
    else await waitFor(() => readLectureState(uid, DATE)?.status !== 'generating');
    return readLectureState(uid, DATE);
  };
  try {
    const waits: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const st = await run();
      assert.equal(st?.audioError?.code, 'STEP_TIMEOUT', `run ${i}`);
      assert.ok(st?.audioRetryAfter);
      const ref = Date.parse(st!.audioRebuildFailedAt || st!.updatedAt);
      waits.push(Math.round((Date.parse(st!.audioRetryAfter!) - ref) / 1000));
    }
    // 30 s, 5 min, then 30 min for the 3rd and later failures
    assert.deepEqual(waits.map((w) => Math.round(w / 10) * 10), [30, 300, 1800, 1800]);
    const gen = readGenFile(uid);
    assert.equal(gen.genCount, 1, 'only the first run generated a script');
    // runs 2-4 were audio rebuilds. A timed-out TTS request may have been billed, so each failed
    // rebuild counts as spend and is NOT refunded (it cannot loop below the caps).
    assert.equal(gen.rebuildCount, 3);
    assert.ok((gen.callCount ?? 0) >= 4, `callCount=${gen.callCount}`);
    assert.equal(gen.cooldownUntil, undefined);
    assert.equal(genFailStreak(userDir(uid), DATE), 4);
    // gate for the next retry is still open: not daily_cap, not cooldown (retry timing lives in audioRetryAfter)
    assert.equal(peekGenGate(userDir(uid), DATE, Date.now(), { kind: 'rebuild' }), null);

    // TTS recovers: the very next retry finishes the lecture, streak resets
    synth.fail = false;
    const ok = await run();
    assert.equal(ok?.status, 'ready');
    assert.equal(ok?.audioStatus, 'ready');
    const done = readGenFile(uid);
    assert.equal(done.genCount, 1);
    assert.equal(done.failStreak, undefined);
  } finally {
    cleanup(uid);
  }
});

test('11/29: a single STEP_TIMEOUT is retried after 30 s, not 30 minutes', async () => {
  const uid = uidFor('e2e_1129');
  try {
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: '11/29', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        throw stepTimeout();
      },
      encodeFn: wavEncode,
    });
    await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
    const st = readLectureState(uid, DATE)!;
    assert.equal(st.audioError?.code, 'STEP_TIMEOUT');
    const waitMs = Date.parse(st.audioRetryAfter!) - Date.parse(st.updatedAt);
    assert.ok(waitMs >= 25_000 && waitMs <= 35_000, `waitMs=${waitMs}`);
    // the gen file carries no cooldown for a retryable failure; the gate is open for the retry
    assert.equal(readGenFile(uid).cooldownUntil, undefined);
  } finally {
    cleanup(uid);
  }
});

test('a retry whose script is saved is gated as a rebuild: script cap exhausted does not block it', async () => {
  const uid = uidFor('kindaware');
  try {
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: 'kind', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        throw stepTimeout();
      },
      encodeFn: wavEncode,
    });
    await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
    // simulate: the script cap is already used up (e.g. 11/26 after two attempts)
    const f = path.join(userDir(uid), `${DATE}.gen.json`);
    fs.writeFileSync(f, JSON.stringify({ ...readGenFile(uid), genCount: lectureDailyGenCap() }));
    assert.ok(peekGenGate(userDir(uid), DATE, Date.now(), { kind: 'job' }));
    assert.equal(peekGenGate(userDir(uid), DATE, Date.now(), { kind: 'rebuild', ignoreCooldown: true }), null);
    let ok = false;
    const st = startLectureJob(ai, uid, DATE, inputs(), [], {
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
      ignoreCooldown: true,
      onReady: () => {
        ok = true;
      },
    });
    assert.equal(st.audioStatus, 'rebuilding', 'delegated to rebuild despite the exhausted script cap');
    await lectureRebuildInFlight(uid, DATE);
    assert.equal(ok, true);
    assert.equal(readLectureState(uid, DATE)?.audioStatus, 'ready');
  } finally {
    cleanup(uid);
  }
});

// ---------------------------------------------------------------------------------------------
// 11/27: a redeployed server left a 31-minute lease behind
// ---------------------------------------------------------------------------------------------

test('11/27: a lease whose holder stopped heartbeating is taken over after the stale window; live and legacy leases still block', () => {
  const lease = (beatAgoMs: number | null, untilInMs: number) => ({
    owner: 'dead-server',
    token: 'dead',
    kind: 'rebuild' as const,
    until: new Date(T0 + untilInMs).toISOString(),
    ...(beatAgoMs === null ? {} : { beatAt: new Date(T0 - beatAgoMs).toISOString() }),
  });
  // beating 60 s ago, 25 min of TTL left: alive
  const live = decideGenAcquire({ genCount: 1, lease: lease(60_000, 25 * 60_000) }, req());
  assert.equal(live.ok, false);
  if (!live.ok) assert.equal(live.skip.reason, 'lease');
  // silent for 151 s, 25 min of TTL left: dead → taken over, nothing else refunded or reset
  const dead = decideGenAcquire({ genCount: 1, lease: lease(GEN_LEASE_STALE_MS + 1000, 25 * 60_000) }, req());
  assert.ok(dead.ok);
  if (dead.ok) {
    assert.equal(dead.next.lease?.token, 'tok-A');
    assert.equal(dead.next.genCount, 2);
  }
  // lease written by an older server (no beatAt): only the TTL counts, as before
  assert.equal(decideGenAcquire({ genCount: 1, lease: lease(null, 25 * 60_000) }, req()).ok, false);
  assert.ok(decideGenAcquire({ genCount: 1, lease: lease(null, -1000) }, req()).ok);
  // our own lease is never blocked by ourselves
  assert.ok(decideGenAcquire({ genCount: 1, lease: { ...lease(10_000, 60_000), owner: 'owner-A' } }, req()).ok);
});

test('11/27 fencing: a taken-over job learns it lost the lease, and its late release cannot clobber the new holder', async () => {
  const uid = uidFor('fence');
  const dir = userDir(uid);
  const mem = memoryRemote();
  try {
    // old holder (this process) acquires, then goes silent
    const a = await acquireGenSlot(dir, DATE, { kind: 'rebuild', ttlMs: 31 * 60_000, remote: mem.remote, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    assert.equal(await a.slot.renew(T0 + 60_000), true, 'heartbeat while the lease is ours');
    // another server asks after the stale window and takes over
    const takeover = await mem.remote.acquire(DATE, req({ owner: 'owner-B', token: 'tok-B', kind: 'rebuild', now: T0 + 60_000 + GEN_LEASE_STALE_MS + 1000 }));
    assert.equal(takeover.ok, true);
    assert.equal(await a.slot.renew(T0 + 5 * 60_000), false, 'old holder is fenced');
    assert.equal(await a.slot.renew(T0 + 6 * 60_000), false, 'and stays fenced');
    // its late failure report must not wipe B's lease or set a cooldown on B's run
    await a.slot.release({ success: false, code: 'STEP_TIMEOUT', now: T0 + 7 * 60_000 });
    const gc = mem.get();
    assert.equal(gc.lease?.token, 'tok-B');
    assert.equal(gc.cooldownUntil, undefined);
    assert.equal(gc.failStreak, undefined);
  } finally {
    cleanup(uid);
  }
});

test('11/27 end to end: a running job heartbeats, and one that loses its lease stops without writing a result', async () => {
  const uid = uidFor('hb');
  const mem = memoryRemote();
  let beats = 0;
  const wrapped: GenRemote = {
    ...mem.remote,
    async renew(d, r) {
      beats += 1;
      // another server owns the lease from the 3rd heartbeat on
      if (beats >= 3) mem.set({ genCount: 1, lease: { owner: 'owner-B', token: 'tok-B', kind: 'rebuild', until: new Date(Date.now() + 600_000).toISOString(), beatAt: new Date().toISOString() } });
      return mem.remote.renew!(d, r);
    },
  };
  let ready = false;
  let synthCalls = 0;
  try {
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: 'hb', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        synthCalls += 1;
        await new Promise((r) => setTimeout(r, 120));
        return silentPcm();
      },
      encodeFn: wavEncode,
      genRemote: wrapped,
      leaseBeatMs: 20,
      onReady: () => {
        ready = true;
      },
    });
    await waitFor(() => beats >= 3);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(beats >= 3, `beats=${beats}`);
    assert.equal(ready, false, 'a fenced job never reports ready');
    assert.notEqual(readLectureState(uid, DATE)?.status, 'ready');
    assert.equal(mem.get().lease?.token, 'tok-B', 'the new holder keeps its lease');
    const beatsAfterFence = beats;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(beats, beatsAfterFence, 'heartbeat timer is stopped once the job ended');
    assert.ok(synthCalls >= 1);
  } finally {
    cleanup(uid);
  }
});

test('peek forgets a remembered foreign-lease skip after 30 s so a finished or dead holder stops blocking', async () => {
  const uid = uidFor('peek');
  const dir = userDir(uid);
  // the remote says "foreign lease until +31 min"; the skip is remembered locally
  const remote: GenRemote = {
    async acquire() {
      return {
        ok: false,
        skip: { reason: 'lease', at: new Date(T0).toISOString(), until: new Date(T0 + 31 * 60_000).toISOString() },
        gc: { genCount: 0 },
      };
    },
    async release() {},
  };
  try {
    const r = await acquireGenSlot(dir, DATE, { kind: 'job', ttlMs: 60_000, remote, now: T0 });
    assert.equal(r.ok, false);
    assert.equal(peekGenGate(dir, DATE, T0 + 10_000)?.reason, 'lease');
    assert.equal(peekGenGate(dir, DATE, T0 + 31_000), null, 'real lease is re-checked against the remote');
  } finally {
    cleanup(uid);
  }
});

test('renew never resurrects a released lease, and a late release from a fenced slot cannot poison the day', async () => {
  const uid = uidFor('late');
  const dir = userDir(uid);
  const mem = memoryRemote();
  try {
    // heartbeat after the lease is gone: ok, but nothing is written back
    assert.deepEqual(applyGenRenew({ genCount: 1 }, { owner: 'o', token: 't', kind: 'job', until: new Date(T0).toISOString(), now: T0 }), {
      ok: true,
      write: false,
      next: { genCount: 1 },
    });
    assert.deepEqual(
      applyGenRenew({ genCount: 1 }, { owner: 'o', token: 't', kind: 'job', until: new Date(T0).toISOString(), now: T0, expectLease: true }),
      { ok: false },
      'a slot that holds a remote lease treats its disappearance as lost'
    );
    const a = await acquireGenSlot(dir, DATE, { kind: 'job', ttlMs: 60_000, remote: mem.remote, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    a.slot.billable.calls = 3;
    await a.slot.release({ success: true, now: T0 + 1000 });
    assert.equal(mem.get().lease, undefined);
    assert.equal(await a.slot.renew(T0 + 2000), true);
    assert.equal(mem.get().lease, undefined, 'a renew racing a release does not bring the lease back');

    // old holder gets fenced, the new holder finishes (lease cleared, day succeeded), then the old one reports a failure
    const b = await acquireGenSlot(dir, DATE, { kind: 'rebuild', ttlMs: 60_000, remote: mem.remote, now: T0 + 10_000 });
    assert.ok(b.ok);
    if (!b.ok) return;
    mem.set({ ...mem.get(), lease: { owner: 'owner-B', token: 'tok-B', kind: 'rebuild', until: new Date(T0 + 400_000).toISOString(), beatAt: new Date(T0 + 11_000).toISOString() } });
    assert.equal(await b.slot.renew(T0 + 12_000), false, 'taken over');
    mem.set({ genCount: 1, rebuildCount: 1, callCount: 20 }); // the new holder finished and released
    assert.equal(await b.slot.renew(T0 + 15_000), false, 'a lease that vanished under a remote-acquired slot means lost');
    await b.slot.release({ success: false, code: 'STEP_TIMEOUT', now: T0 + 20_000 });
    const gc = mem.get();
    assert.equal(gc.failStreak, undefined, 'the finished day keeps its clean streak');
    assert.equal(gc.cooldownUntil, undefined);
  } finally {
    cleanup(uid);
  }
});

test('LECTURE_DAILY_REBUILD_CAP: 1..50 accepted, anything else falls back to 8', () => {
  assert.equal(lectureDailyRebuildCap({ LECTURE_DAILY_REBUILD_CAP: '3' } as NodeJS.ProcessEnv), 3);
  assert.equal(lectureDailyRebuildCap({ LECTURE_DAILY_REBUILD_CAP: '50' } as NodeJS.ProcessEnv), 50);
  for (const bad of ['0', '51', '-1', 'x', '', '2.5']) {
    assert.equal(lectureDailyRebuildCap({ LECTURE_DAILY_REBUILD_CAP: bad } as NodeJS.ProcessEnv), LECTURE_DAILY_REBUILD_CAP_DEFAULT, bad);
  }
  assert.equal(lectureDailyRebuildCap({} as NodeJS.ProcessEnv), LECTURE_DAILY_REBUILD_CAP_DEFAULT);
  // boundary at the default: the 8th rebuild is allowed, the 9th is not
  assert.ok(decideGenAcquire({ genCount: 0, rebuildCount: 7 }, req({ kind: 'rebuild' })).ok);
  assert.equal(decideGenAcquire({ genCount: 0, rebuildCount: 8 }, req({ kind: 'rebuild' })).ok, false);
});

test('diag.json shows dailyRebuildCount and dailyCallCount once they are non-zero (and omits them at zero)', () => {
  const uid = uidFor('diag');
  const st: FeedSyncState = { uid, secret: 'd'.repeat(48), quizCount: 0, newMistakes: inputs(), reviewMistakes: [], syncedAt: new Date(T0).toISOString() };
  try {
    fs.mkdirSync(userDir(uid), { recursive: true });
    const before = buildFeedDiag(st, { date: DATE, now: T0 });
    assert.equal('dailyRebuildCount' in before, false);
    assert.equal('dailyCallCount' in before, false);
    fs.writeFileSync(path.join(userDir(uid), `${DATE}.gen.json`), JSON.stringify({ genCount: 1, rebuildCount: 3, callCount: 41 }));
    const diag = buildFeedDiag(st, { date: DATE, now: T0 });
    assert.equal(diag.dailyRebuildCount, 3);
    assert.equal(diag.dailyCallCount, 41);
    assert.equal(diag.dailyGenCount, 1);
  } finally {
    cleanup(uid);
  }
});

test('11/27 feed path: a foreign-lease skip asks the feed to come back in ~30 s, not after the 31-minute lease TTL', async () => {
  const uid = uidFor('leaseskip');
  const remote: GenRemote = {
    async acquire(_d, r) {
      return {
        ok: false,
        skip: { reason: 'lease', at: new Date(r.now).toISOString(), until: new Date(r.now + 31 * 60_000).toISOString() },
        gc: { genCount: 0 },
      };
    },
    async release() {},
  };
  try {
    const t = Date.now();
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: 'skip', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
      genRemote: remote,
    });
    await waitFor(() => Boolean(readLectureState(uid, DATE)?.audioRetryAfter));
    const st = readLectureState(uid, DATE)!;
    assert.equal(st.error, 'GEN_SKIPPED');
    const waitMs = Date.parse(st.audioRetryAfter!) - t;
    assert.ok(waitMs > 0 && waitMs <= 35_000, `retry in ${waitMs} ms`);
  } finally {
    cleanup(uid);
  }
});

test('release by a slot whose remote lease is gone (another holder finished the day) only refunds/adds calls', () => {
  const finished = { genCount: 1, rebuildCount: 1, callCount: 20 };
  const next = applyGenRelease(finished, {
    token: 'old', kind: 'rebuild', calls: 3, refund: false, success: false, failed: true,
    cooldownUntil: new Date(T0 + 1_800_000).toISOString(), cooldownCode: 'STEP_TIMEOUT', expectLease: true,
  });
  assert.equal(next.callCount, 23);
  assert.equal(next.failStreak, undefined);
  assert.equal(next.cooldownUntil, undefined);
});

test('a TTS failure with 3 timed-out attempts adds 3 to the day\'s billable calls, NO_AUDIO adds its attempts too', async () => {
  for (const [name, mk] of [
    ['timeout3', () => Object.assign(new Error('lecture TTS timed out'), { name: 'TimeoutError', attempts: 3 })],
    ['noaudio2', () => Object.assign(new Error('TTS 음성 데이터 없음'), { attempts: 2 })],
  ] as const) {
    const uid = uidFor(`attempts_${name}`);
    try {
      startLectureJob(ai, uid, DATE, inputs(), [], {
        generateScriptFn: async () => ({ title: 'x', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
        synthesizeFn: async () => {
          throw mk();
        },
        encodeFn: wavEncode,
      });
      await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
      await waitFor(() => (readGenFile(uid).callCount ?? 0) > 0);
      const calls = readGenFile(uid).callCount ?? 0;
      assert.ok(calls >= (name === 'timeout3' ? 3 : 2), `${name}: callCount=${calls}`);
    } finally {
      cleanup(uid);
    }
  }
});
