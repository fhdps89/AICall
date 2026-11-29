import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import { buildFeedDiag, type FeedSyncState } from '../server/feed.ts';
import {
  DATA_DIR,
  lectureGenDiag,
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
  LECTURE_BACKUP_RETRY_DELAYS_MS,
  acquireLectureGenLease,
  cancelLectureBackupRetries,
  decryptLectureBackup,
  encryptLectureBackup,
  feedDocId,
  pendingLectureBackupRetries,
  persistLectureBackups,
  saveLectureBackup,
} from '../server/feedStore.ts';
import {
  GEN_LEASE_SKIP_RECHECK_MS,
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

// ---------------------------------------------------------------------------------------------
// PR-08 LG-06: an unreachable remote lease fails closed
// ---------------------------------------------------------------------------------------------

test('LG-06: a configured remote lease that is unavailable skips for 30 s instead of falling back to the local lease', async () => {
  const uid = uidFor('failclosed');
  const dir = userDir(uid);
  const unavailable: GenRemote = {
    async acquire() {
      return { ok: 'unavailable' };
    },
    async release() {},
  };
  const throwing: GenRemote = {
    async acquire() {
      throw new Error('socket hang up');
    },
    async release() {},
  };
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    for (const remote of [unavailable, throwing]) {
      const r = await acquireGenSlot(dir, DATE, { kind: 'job', ttlMs: 60_000, remote, now: T0 });
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.skip.reason, 'lease');
      assert.equal(Date.parse(r.skip.until!) - Date.parse(r.skip.at), GEN_LEASE_SKIP_RECHECK_MS);
      assert.equal(GEN_LEASE_SKIP_RECHECK_MS, 30_000);
      // no slot was taken: nothing counted, no lease kept
      const gc = readGenFile(uid);
      assert.equal(gc.genCount, 0);
      assert.equal(gc.lease, undefined);
      // remembered for 30 s, then looked at again
      assert.equal(peekGenGate(dir, DATE, T0 + 10_000)?.reason, 'lease');
      assert.equal(peekGenGate(dir, DATE, T0 + 31_000), null);
    }
    // diag is consistent with the other skip reasons
    const diag = lectureGenDiag(uid, DATE, T0 + 5_000);
    assert.equal(diag.genSkipReason, 'lease');
    assert.equal(diag.genLeaseMode, 'firestore');
    assert.equal(diag.dailyGenCount, 0);
    assert.equal(Date.parse(diag.genBlockedUntil!), T0 + 30_000);
    // without any remote the local lease still works
    cleanup(uid);
    const local = await acquireGenSlot(dir, DATE, { kind: 'job', ttlMs: 60_000, now: T0 });
    assert.equal(local.ok, true);
    if (local.ok) await local.slot.release({ success: true });
  } finally {
    console.warn = origWarn;
    cleanup(uid);
  }
});

test('LG-06: startLectureJob with an unreachable remote lease generates nothing and asks to come back in ~30 s', async () => {
  const uid = uidFor('failclosed_job');
  let scriptCalls = 0;
  const unavailable: GenRemote = {
    async acquire() {
      return { ok: 'unavailable' };
    },
    async release() {},
  };
  try {
    const t = Date.now();
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: 'no', items: items(), coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
      genRemote: unavailable,
    });
    await waitFor(() => Boolean(readLectureState(uid, DATE)?.audioRetryAfter));
    const st = readLectureState(uid, DATE)!;
    assert.equal(st.status, 'failed');
    assert.equal(st.error, 'GEN_SKIPPED');
    assert.equal(scriptCalls, 0, 'no duplicate (billed) generation while the lease cannot be checked');
    const waitMs = Date.parse(st.audioRetryAfter!) - t;
    assert.ok(waitMs > 0 && waitMs <= 35_000, `retry in ${waitMs} ms`);
  } finally {
    cleanup(uid);
  }
});

// ---------------------------------------------------------------------------------------------
// PR-08 LG-10: the script cap must not strand a failed lecture that still has its script
// ---------------------------------------------------------------------------------------------

test('LG-10: new candidates hit the script cap but the failed lecture has a script: retried as an audio rebuild, new candidates wait', async () => {
  const uid = uidFor('lg10');
  try {
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: 'kept', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        throw stepTimeout();
      },
      encodeFn: wavEncode,
    });
    await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
    assert.equal(readLectureState(uid, DATE)?.script?.length, 1);
    const f = path.join(userDir(uid), `${DATE}.gen.json`);
    fs.writeFileSync(f, JSON.stringify({ ...readGenFile(uid), genCount: lectureDailyGenCap() }));
    const withNew: LectureMistakeInput[] = [
      ...inputs(),
      { id: 'm2', myPhrase: 'He go', naturalPhrase: 'He goes', createdAt: '2026-11-26T01:00:00.000Z' },
    ];
    assert.equal(peekGenGate(userDir(uid), DATE, Date.now(), { kind: 'job', ignoreCooldown: true })?.reason, 'daily_cap');
    let ok = false;
    let scriptCalls = 0;
    const st = startLectureJob(ai, uid, DATE, withNew, [], {
      generateScriptFn: async () => {
        scriptCalls += 1;
        return { title: 'never', items: items(), coachNote: '첫 문장. 둘째 문장.' };
      },
      synthesizeFn: async () => silentPcm(),
      encodeFn: wavEncode,
      ignoreCooldown: true,
      onReady: () => {
        ok = true;
      },
    });
    assert.equal(st.audioStatus, 'rebuilding', 'delegated to an audio rebuild instead of GEN_SKIPPED');
    await lectureRebuildInFlight(uid, DATE);
    assert.equal(ok, true);
    assert.equal(scriptCalls, 0, 'no new script was generated');
    const done = readLectureState(uid, DATE)!;
    assert.equal(done.status, 'ready');
    assert.equal(done.audioStatus, 'ready');
    assert.equal(done.title, 'kept');
    assert.ok(!(done.inputNewIds ?? []).includes('m2'), 'the new candidate waits for tomorrow');
    const gc = readGenFile(uid);
    assert.equal(gc.genCount, lectureDailyGenCap(), 'the script counter is not used');
    assert.equal(gc.rebuildCount, 1, 'the rebuild is counted as a rebuild');
  } finally {
    cleanup(uid);
  }
});

test('LG-10: the substitute still obeys the caps: rebuild cap spent, or no saved script, keeps GEN_SKIPPED', async () => {
  const uid = uidFor('lg10_caps');
  const withNew: LectureMistakeInput[] = [
    ...inputs(),
    { id: 'm2', myPhrase: 'He go', naturalPhrase: 'He goes', createdAt: '2026-11-26T01:00:00.000Z' },
  ];
  const origErr = console.error;
  console.error = () => {};
  try {
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => ({ title: 'kept', items: items(), coachNote: '첫 문장. 둘째 문장.' }),
      synthesizeFn: async () => {
        throw stepTimeout();
      },
      encodeFn: wavEncode,
    });
    await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
    const f = path.join(userDir(uid), `${DATE}.gen.json`);
    fs.writeFileSync(
      f,
      JSON.stringify({ ...readGenFile(uid), genCount: lectureDailyGenCap(), rebuildCount: lectureDailyRebuildCap() })
    );
    const blocked = startLectureJob(ai, uid, DATE, withNew, [], { ignoreCooldown: true, synthesizeFn: async () => silentPcm() });
    assert.equal(blocked.error, 'GEN_SKIPPED');
    assert.equal(blocked.audioStatus, undefined);
    assert.equal(lectureRebuildInFlight(uid, DATE), undefined);
    cleanup(uid);

    // a failure before any script existed: nothing to rebuild from
    startLectureJob(ai, uid, DATE, inputs(), [], {
      generateScriptFn: async () => {
        throw new Error('boom');
      },
    });
    await waitFor(() => readLectureState(uid, DATE)?.status === 'failed');
    assert.equal(readLectureState(uid, DATE)?.script, undefined);
    fs.writeFileSync(f, JSON.stringify({ ...readGenFile(uid), genCount: lectureDailyGenCap() }));
    const noScript = startLectureJob(ai, uid, DATE, withNew, [], { ignoreCooldown: true });
    assert.equal(noScript.error, 'GEN_SKIPPED');
    assert.equal(lectureRebuildInFlight(uid, DATE), undefined);
  } finally {
    console.error = origErr;
    cleanup(uid);
  }
});

// ---------------------------------------------------------------------------------------------
// PR-08 LG-07: lecture backups are CAS writes that keep genControl
// ---------------------------------------------------------------------------------------------

const BK_SECRET = 'b'.repeat(48);

/** Firestore REST stand-in with updateTime preconditions (PATCH query and commit writes) and an injectable race. */
function casFirestore() {
  const docs = new Map<string, { fields: any; updateTime: string }>();
  let clock = 0;
  const writes: string[] = [];
  const ctl: { down: boolean; beforeWrite?: (key: string) => void } = { down: false };
  const put = (key: string, fields: any) => {
    docs.set(key, { fields, updateTime: `2026-11-29T00:00:${String(++clock).padStart(2, '0')}.000000Z` });
  };
  const keyOf = (s: string) => s.split('/documents/')[1];
  const holds = (key: string, pre: { updateTime?: string; exists?: boolean }) => {
    const d = docs.get(key);
    if (pre.updateTime !== undefined) return d?.updateTime === pre.updateTime;
    if (pre.exists !== undefined) return Boolean(d) === pre.exists;
    return true;
  };
  const conflict = { ok: false, status: 409, text: async () => 'ABORTED' };
  const fetchFn = async (url: string, init: any = {}) => {
    const u = String(url);
    if (ctl.down) return { ok: false, status: 503, text: async () => '' };
    if (u.endsWith(':commit')) {
      const body = JSON.parse(init.body);
      ctl.beforeWrite?.('commit');
      for (const w of body.writes) {
        if (w.currentDocument && !holds(keyOf(w.update.name), w.currentDocument)) return conflict;
      }
      for (const w of body.writes) {
        put(keyOf(w.update.name), w.update.fields);
        writes.push(`commit:${keyOf(w.update.name).split('/days/')[1]}`);
      }
      return { ok: true, status: 200 };
    }
    const [pathPart, query = ''] = u.split('?');
    const key = keyOf(pathPart);
    if (init.method === 'PATCH') {
      ctl.beforeWrite?.(key);
      const ut = /currentDocument\.updateTime=([^&]+)/.exec(query);
      const ex = /currentDocument\.exists=(true|false)/.exec(query);
      const pre = ut ? { updateTime: decodeURIComponent(ut[1]) } : ex ? { exists: ex[1] === 'true' } : {};
      if (!holds(key, pre)) return conflict;
      put(key, JSON.parse(init.body).fields);
      writes.push(`patch:${key.split('/days/')[1]}${query ? '?cond' : ''}`);
      return { ok: true, status: 200 };
    }
    const d = docs.get(key);
    if (!d) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => ({ fields: d.fields, updateTime: d.updateTime }) };
  };
  const daysKey = (date: string) => `feeds/${feedDocId(BK_SECRET)}/days/${date}`;
  const read = (date: string): any => {
    const d = docs.get(daysKey(date));
    return d ? decryptLectureBackup(BK_SECRET, d.fields.iv.stringValue, d.fields.data.stringValue) : null;
  };
  /** Another instance writes the doc (e.g. a lease or a counter) behind our back. */
  const writeAsOtherInstance = (date: string, mutate: (raw: any) => any) => {
    const raw = read(date) ?? { date };
    const enc = encryptLectureBackup(BK_SECRET, mutate(raw));
    put(daysKey(date), {
      iv: { stringValue: enc.iv },
      data: { stringValue: enc.data },
      updatedAt: { stringValue: new Date().toISOString() },
    });
  };
  return { fetchFn, docs, writes, ctl, read, writeAsOtherInstance, daysKey };
}

function backupState(uid: string, title: string): any {
  return {
    uid,
    date: DATE,
    status: 'ready',
    title,
    script: items(),
    coachNote: '첫 문장. 둘째 문장.',
    itemCount: 1,
    newMistakeIds: ['m1'],
    reviewMistakeIds: [],
    ttsEngine: 'gemini',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:10:00.000Z',
  };
}

async function withFakeFirestore<T>(fake: ReturnType<typeof casFirestore>, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const origWarn = console.warn;
  (globalThis as any).fetch = fake.fetchFn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    (globalThis as any).fetch = realFetch;
    console.warn = origWarn;
    cancelLectureBackupRetries();
  }
}

test('LG-07: a days backup replaces the lecture fields but keeps genControl, even when the cached copy is stale', async () => {
  const fake = casFirestore();
  await withFakeFirestore(fake, async () => {
    // our instance took the lease (genCount 1); the process now holds that copy in its cache
    const acq = await acquireLectureGenLease(BK_SECRET, DATE, req({ owner: 'us', token: 'tok-us' }));
    assert.equal(acq.ok, true);
    // another instance finished the day meanwhile: genCount 2, a failure cooldown, calls counted
    fake.writeAsOtherInstance(DATE, (raw) => ({
      ...raw,
      genControl: { genCount: 2, callCount: 30, failStreak: 1, cooldownUntil: '2026-11-27T00:00:00.000Z' },
    }));
    await saveLectureBackup(BK_SECRET, backupState('u_lg07', '백업 제목'));
    const doc = fake.read(DATE);
    assert.equal(doc.title, '백업 제목');
    assert.equal(doc.script.length, 1);
    assert.equal(doc.genControl.genCount, 2, 'the stale cached genCount 1 was not written back');
    assert.equal(doc.genControl.callCount, 30);
    assert.equal(doc.genControl.failStreak, 1);
    assert.equal(doc.genControl.cooldownUntil, '2026-11-27T00:00:00.000Z');
    assert.deepEqual(Object.keys(fake.docs.get(fake.daysKey(DATE))!.fields).sort(), ['data', 'iv', 'updatedAt']);
    assert.ok(fake.writes.every((w) => w.endsWith('?cond')), 'every days write carried a precondition');
  });
});

test('LG-07: a lost race is re-read and retried, and when the doc keeps changing nothing is overwritten', async () => {
  const fake = casFirestore();
  await withFakeFirestore(fake, async () => {
    await acquireLectureGenLease(BK_SECRET, DATE, req({ owner: 'us', token: 'tok-us' }));
    // one race: the doc changes between our read and our write
    let raced = 0;
    fake.ctl.beforeWrite = () => {
      if (raced++ === 0) {
        fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { ...raw.genControl, callCount: 12 } }));
      }
    };
    await saveLectureBackup(BK_SECRET, backupState('u_lg07', '두 번째 시도'));
    assert.equal(fake.read(DATE).title, '두 번째 시도');
    assert.equal(fake.read(DATE).genControl.callCount, 12, 'the other instance\'s update survived');

    // a doc that changes on every attempt: the backup gives up without writing, and is deferred
    fake.ctl.beforeWrite = () =>
      fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { ...raw.genControl, callCount: (raw.genControl?.callCount ?? 0) + 1 } }));
    const before = fake.read(DATE);
    await assert.rejects(saveLectureBackup(BK_SECRET, backupState('u_lg07', '덮어쓰면 안 됨')), /conflict/);
    assert.equal(fake.read(DATE).title, before.title, 'the lecture fields were not overwritten');
    assert.equal(pendingLectureBackupRetries(), 1);
  });
});

test('LG-07: no read of the days doc means no write; the backup is deferred and lands once the store is back', async () => {
  const fake = casFirestore();
  const delays = [...LECTURE_BACKUP_RETRY_DELAYS_MS];
  LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, 20, 20, 20);
  try {
    await withFakeFirestore(fake, async () => {
      fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { genCount: 1, callCount: 9 } }));
      fake.ctl.down = true;
      await assert.rejects(saveLectureBackup(BK_SECRET, backupState('u_lg07', '미뤄진 백업')), /unavailable/);
      assert.deepEqual(fake.writes, [], 'nothing was written without a known genControl');
      assert.equal(fake.read(DATE).title, undefined);
      assert.equal(pendingLectureBackupRetries(), 1);
      fake.ctl.down = false;
      await waitFor(() => pendingLectureBackupRetries() === 0 && fake.read(DATE).title === '미뤄진 백업');
      assert.equal(fake.read(DATE).title, '미뤄진 백업');
      assert.equal(fake.read(DATE).genControl.callCount, 9, 'genControl survived the deferred write');
    });
  } finally {
    LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, ...delays);
  }
});

test('LG-07: the audio commit is conditioned on the days doc too: genControl is kept, and a lost race writes no chunks', async () => {
  const uid = uidFor('lg07_commit');
  const fake = casFirestore();
  const dir = userDir(uid);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${DATE}.m4a`), crypto.randomBytes(2_000));
    const st = { ...backupState(uid, '커밋 백업'), audioFile: `${DATE}.m4a`, audioBackupId: 'bak-lg07' };
    fs.writeFileSync(path.join(dir, `${DATE}.json`), JSON.stringify(st));
    await withFakeFirestore(fake, async () => {
      await acquireLectureGenLease(BK_SECRET, DATE, req({ owner: 'us', token: 'tok-us' }));
      fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { ...raw.genControl, callCount: 21 } }));
      const ok = await persistLectureBackups(BK_SECRET, st);
      assert.equal(ok.result, 'ok');
      assert.equal(fake.read(DATE).genControl.callCount, 21);
      assert.equal(fake.read(DATE).audioBackupId, 'bak-lg07');
      assert.ok(fake.writes.some((w) => w.startsWith('commit:') && w.includes('/audio/')) || fake.writes.includes(`commit:${DATE}`));

      // the doc changes under every commit: nothing is committed (chunks included), and the fallback does not overwrite either
      const writesBefore = fake.writes.length;
      const titleBefore = fake.read(DATE).title;
      fake.ctl.beforeWrite = () =>
        fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { ...raw.genControl, callCount: raw.genControl.callCount + 1 } }));
      // the race hook itself writes (as another instance): count only our own writes
      const res = await persistLectureBackups(BK_SECRET, { ...st, title: '덮으면 안 됨', audioBackupId: 'bak-lg07-b' });
      assert.notEqual(res.result, 'ok');
      assert.equal(res.httpStatus, 409);
      assert.equal(fake.read(DATE).title, titleBefore);
      assert.equal(fake.read(DATE).audioBackupId, 'bak-lg07');
      assert.equal(fake.writes.slice(writesBefore).filter((w) => w.startsWith('commit:') || w.startsWith('patch:')).length, 0);
    });
  } finally {
    cleanup(uid);
  }
});

test('LG-07 (gate r1): a late pointer-less retry never writes away audio pointers that landed after it was queued', async () => {
  const fake = casFirestore();
  const delays = [...LECTURE_BACKUP_RETRY_DELAYS_MS];
  LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, 20, 20, 20);
  try {
    await withFakeFirestore(fake, async () => {
      fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, genControl: { genCount: 1, callCount: 3 } }));
      fake.ctl.down = true;
      // a pointer-less copy of the lecture fails and is queued for a retry
      await assert.rejects(saveLectureBackup(BK_SECRET, backupState('u_lg07r', '포인터 없음')), /unavailable/);
      assert.equal(pendingLectureBackupRetries(), 1);
      // the same lecture (same createdAt) is then backed up with its audio pointers by another path
      fake.writeAsOtherInstance(DATE, (raw) => ({
        ...raw,
        ...backupState('u_lg07r', '포인터 있음'),
        audioBackupId: 'bak-late',
        audioChunks: 2,
      }));
      fake.ctl.down = false;
      await waitFor(() => pendingLectureBackupRetries() === 0);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fake.read(DATE).audioBackupId, 'bak-late', 'the late retry did not drop the pointers');
      assert.equal(fake.read(DATE).audioChunks, 2);
      assert.equal(fake.read(DATE).title, '포인터 있음');
    });
  } finally {
    LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, ...delays);
  }
});

test('LG-07 (gate r1): a successful audio commit cancels a queued older retry for that day', async () => {
  const uid = uidFor('lg07_cancel');
  const fake = casFirestore();
  const dir = userDir(uid);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${DATE}.m4a`), crypto.randomBytes(2_000));
    const st = { ...backupState(uid, '커밋 백업'), audioFile: `${DATE}.m4a`, audioBackupId: 'bak-cancel' };
    fs.writeFileSync(path.join(dir, `${DATE}.json`), JSON.stringify(st));
    await withFakeFirestore(fake, async () => {
      await acquireLectureGenLease(BK_SECRET, DATE, req({ owner: 'us', token: 'tok-us' }));
      fake.ctl.down = true;
      await assert.rejects(saveLectureBackup(BK_SECRET, backupState(uid, '먼저 실패')), /unavailable/);
      assert.equal(pendingLectureBackupRetries(), 1);
      fake.ctl.down = false;
      const ok = await persistLectureBackups(BK_SECRET, st);
      assert.equal(ok.result, 'ok');
      assert.equal(pendingLectureBackupRetries(), 0, 'the older retry was cancelled');
      assert.equal(fake.read(DATE).audioBackupId, 'bak-cancel');
    });
  } finally {
    cleanup(uid);
  }
});

test('PR-10 (gate r2): the audio commit keeps a delivery already on the days doc, and a deferred delivery still lands on a newer doc', async () => {
  const uid = uidFor('pr10_deliv');
  const fake = casFirestore();
  const dir = userDir(uid);
  const delays = [...LECTURE_BACKUP_RETRY_DELAYS_MS];
  LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, 20, 20, 20);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${DATE}.m4a`), crypto.randomBytes(2_000));
    const st = { ...backupState(uid, '발송본'), audioFile: `${DATE}.m4a`, audioBackupId: 'bak-pr10' };
    fs.writeFileSync(path.join(dir, `${DATE}.json`), JSON.stringify(st));
    await withFakeFirestore(fake, async () => {
      await acquireLectureGenLease(BK_SECRET, DATE, req({ owner: 'us', token: 'tok-us' }));
      // 1) the box's delivery is on the doc; then an audio commit of the same version (no deliveredAt) lands
      fake.writeAsOtherInstance(DATE, (raw) => ({ ...raw, ...backupState(uid, '발송본'), deliveredAt: '2026-11-26T22:05:00.000Z', tgMessageId: '77' }));
      const ok = await persistLectureBackups(BK_SECRET, st);
      assert.equal(ok.result, 'ok');
      assert.equal(fake.read(DATE).audioBackupId, 'bak-pr10');
      assert.equal(fake.read(DATE).deliveredAt, '2026-11-26T22:05:00.000Z', 'the audio commit kept the delivery');
      assert.equal(fake.read(DATE).tgMessageId, '77');
      // a late plain backup of the same version keeps it too
      await saveLectureBackup(BK_SECRET, { ...st, updatedAt: '2026-11-26T23:00:00.000Z' });
      assert.equal(fake.read(DATE).deliveredAt, '2026-11-26T22:05:00.000Z');
      // another version starts undelivered
      await saveLectureBackup(BK_SECRET, { ...st, createdAt: '2026-11-26T23:30:00.000Z', updatedAt: '2026-11-26T23:31:00.000Z' });
      assert.equal(fake.read(DATE).deliveredAt, undefined);

      // 2) a delivery save fails and is queued; meanwhile a newer doc of that version with pointers lands
      fake.writeAsOtherInstance(DATE, (raw) => {
        const { deliveredAt: _d, tgMessageId: _t, ...rest } = raw;
        return { ...rest, ...backupState(uid, '새 문서'), audioBackupId: 'bak-new', audioChunks: 2, updatedAt: '2026-11-27T01:00:00.000Z' };
      });
      fake.ctl.down = true;
      await assert.rejects(
        saveLectureBackup(BK_SECRET, { ...backupState(uid, '발송 기록'), deliveredAt: '2026-11-26T22:06:00.000Z', tgMessageId: '78' }),
        /unavailable/
      );
      fake.ctl.down = false;
      await waitFor(() => pendingLectureBackupRetries() === 0);
      await new Promise((r) => setTimeout(r, 30));
      const doc = fake.read(DATE);
      assert.equal(doc.deliveredAt, '2026-11-26T22:06:00.000Z', 'the deferred delivery landed');
      assert.equal(doc.tgMessageId, '78');
      assert.equal(doc.audioBackupId, 'bak-new', 'the newer doc kept its pointers');
      assert.equal(doc.title, '새 문서');
    });
  } finally {
    LECTURE_BACKUP_RETRY_DELAYS_MS.splice(0, LECTURE_BACKUP_RETRY_DELAYS_MS.length, ...delays);
    cleanup(uid);
  }
});
