import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLatestDebouncer } from '../src/services/session/latestDebouncer.ts';

/** Manual clock + timers so the 3 s / 20 s behaviour is tested without waiting. */
function harness(write: (v: number[]) => unknown, delayMs = 3000, maxWaitMs = 20000) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const d = createLatestDebouncer<number[]>(write, {
    delayMs,
    maxWaitMs,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
  });
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
      await Promise.resolve();
    }
    now = end;
  };
  return { d, advance, timers: () => timers.size };
}

test('CL-07: pieces arriving every 500 ms for 60 s write the transcript ~every 20 s, not 120 times (>= 80% fewer)', async () => {
  const writes: number[][] = [];
  const h = harness((v) => { writes.push(v); });
  const pieces = 120;
  for (let i = 1; i <= pieces; i++) {
    h.d.push([i]);
    await h.advance(500);
  }
  await h.advance(3000);
  assert.ok(writes.length <= pieces * 0.2, `${writes.length} writes for ${pieces} pieces`);
  assert.deepEqual(writes[writes.length - 1], [pieces], 'the last write carries the latest transcript');
  assert.ok(writes.length >= 3, 'there were writes during the call, not only at the end');
});

test('CL-07: a pause of 3 s after the last piece writes once with the latest value only', async () => {
  const writes: number[][] = [];
  const h = harness((v) => { writes.push(v); });
  h.d.push([1]);
  await h.advance(1000);
  h.d.push([1, 2]);
  await h.advance(2999);
  assert.equal(writes.length, 0, 'the second piece restarted the 3 s wait');
  await h.advance(1);
  assert.deepEqual(writes, [[1, 2]]);
  await h.advance(10_000);
  assert.equal(writes.length, 1, 'nothing pending, nothing written');
});

test('CL-07: flush() (turnComplete / leaving) writes at once and clears the timer; cancel() drops it (hang-up writes the full transcript)', async () => {
  const writes: number[][] = [];
  const h = harness((v) => { writes.push(v); });
  h.d.push([1]);
  h.d.push([1, 2]);
  await h.d.flush();
  assert.deepEqual(writes, [[1, 2]]);
  assert.equal(h.timers(), 0);
  await h.advance(10_000);
  assert.equal(writes.length, 1);
  await h.d.flush();
  assert.equal(writes.length, 1, 'flush with nothing pending writes nothing');
  h.d.push([9]);
  assert.equal(h.d.hasPending(), true);
  h.d.cancel();
  assert.equal(h.d.hasPending(), false);
  await h.advance(10_000);
  assert.equal(writes.length, 1);
});

test('CL-07: a failing write does not break the queue; lastTranscriptAt freshness stays far inside the 2-minute interruption check', async () => {
  let n = 0;
  const writes: number[][] = [];
  const h = harness((v) => {
    n += 1;
    if (n === 1) throw new Error('offline');
    writes.push(v);
  });
  h.d.push([1]);
  await h.advance(3000);
  h.d.push([2]);
  await h.advance(3000);
  assert.deepEqual(writes, [[2]]);
  // continuous chatter: the longest gap between writes is maxWait (20 s) < 2 min
  let clock = 0;
  const writeTimes: number[] = [];
  const h3 = harness(() => { writeTimes.push(clock); });
  for (let i = 0; i < 400; i++) {
    h3.d.push([i]);
    await h3.advance(500);
    clock += 500;
  }
  for (let i = 1; i < writeTimes.length; i++) assert.ok(writeTimes[i] - writeTimes[i - 1] <= 21_000, `gap ${writeTimes[i] - writeTimes[i - 1]}`);
  assert.ok(20_000 < 2 * 60_000);
});

test('CL-07 wiring: NewCallScreen pushes into the queue, flushes on turnComplete and teardown, cancels before the final write', () => {
  const src = fs.readFileSync('src/ui/call/NewCallScreen.tsx', 'utf8');
  assert.match(src, /createLatestDebouncer<LiveTranscriptItem\[\]>/);
  assert.match(src, /delayMs: 3000, maxWaitMs: 20000/);
  assert.match(src, /transcriptWriterRef\.current\?\.push\(allTranscripts\)/);
  assert.match(src, /onTurnComplete: \(\) => \{\s*if \(!isCancelled\) void transcriptWriterRef\.current\?\.flush\(\);/);
  assert.match(src, /if \(!hangingUpRef\.current\) void transcriptWriterRef\.current\?\.flush\(\);/);
  const cancelAt = src.indexOf('transcriptWriterRef.current?.cancel()');
  const finalizeAt = src.indexOf('await finalizeCallSession(');
  assert.ok(cancelAt > 0 && cancelAt < finalizeAt, 'cancelled right before finalizeCallSession');
  // the old per-piece write is gone from the callback
  assert.equal((src.match(/updateSessionLiveTranscript\(/g) ?? []).length, 1);
});
