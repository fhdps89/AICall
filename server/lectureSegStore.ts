/**
 * Encrypted Firestore store for finished morning-lecture TTS segments (PCM), so a retry after a
 * server restart or redeploy continues from the failed segment instead of paying for TTS again.
 *
 * - Doc path: feeds/{feedDocId(secret)}/seg/{slot}_{part} (no date in the path, so each day overwrites the
 *   same ≤512 documents and storage stays bounded; the date lives in the encrypted header/AAD, a blob from
 *   another day fails to authenticate and is treated as a miss). `slot` is the position of the
 *   segment/chunk in the speech plan (0..63), `part` splits one encrypted segment into <=600 KB pieces
 *   (0..7). The same slots are overwritten the next day, so storage stays bounded without delete rights.
 * - Blob layout: "OCS1"(4) | iv(12) | ciphertext | authTag(16), AES-256-GCM with feedCipherKey(secret),
 *   AAD = `aicall-lecture-seg:${date}:${fp}:${segKey}`; plaintext = headerLen(4) | header JSON | PCM.
 *   A segment is restored only when the header date/fp/segKey/textHash/rate/samples all match.
 * - Needs the `seg/{sid}` rule in firestore.rules. Without it Firestore answers 403: the store switches
 *   itself off for a while and generation keeps working from the local disk cache only.
 * Never logs secrets, feed doc ids, URLs, or audio.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { feedCipherKey, feedCipherKeys, feedDocId } from './feedStore.ts';
import { firestoreDocUrl } from './userKey.ts';

export const SEG_SLOT_MAX = 64;
export const SEG_PART_MAX = 8;
export const SEG_PART_RAW_BYTES = 600_000;
export const SEG_FETCH_TIMEOUT_MS = 15_000;
export const SEG_WRITE_TIMEOUT_MS = 20_000;
export const SEG_DISABLE_MS = 30 * 60 * 1000;

const MAGIC = Buffer.from('OCS1', 'ascii');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface SegWant {
  /** Position in the flattened speech plan (0..SEG_SLOT_MAX-1). */
  slot: number;
  /** Cache key used by the local segment cache: `3` or `3.1`. */
  segKey: string;
  /** Hash of the segment text and speaker mode (see segHash in lecture.ts). */
  textHash: string;
}

export interface LectureSegStore {
  /** Download missing segments into destDir (as pcm files named by fileFor). Returns how many were restored. */
  prefetch(
    date: string,
    fp: string,
    wants: SegWant[],
    destDir: string,
    fileFor: (w: SegWant) => string,
    signal?: AbortSignal
  ): Promise<number>;
  /** Queue an upload of a finished segment. Never throws, never blocks. */
  put(date: string, fp: string, want: SegWant, pcm: Buffer, rate: number): void;
  /** Wait (bounded) for queued uploads, e.g. before reporting a failed job. */
  flush(timeoutMs: number): Promise<void>;
  /** Drop queued uploads and abort in-flight ones (job finished, nothing left to protect). */
  cancel(): void;
}

interface SegHeader {
  v: 1;
  date: string;
  fp: string;
  segKey: string;
  textHash: string;
  rate: number;
  samples: number;
}

export function encryptSegment(secret: string, header: SegHeader, pcm: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);
  const cipher = crypto.createCipheriv('aes-256-gcm', feedCipherKey(secret), iv);
  cipher.setAAD(Buffer.from(`aicall-lecture-seg:${header.date}:${header.fp}:${header.segKey}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.concat([lenBuf, headerBuf, pcm])), cipher.final()]);
  return Buffer.concat([MAGIC, iv, ct, cipher.getAuthTag()]);
}

/** Sample rate of the on-disk segment cache (lecture.ts RATE). */
const SEG_CACHE_RATE = 24000;

export function decryptSegment(
  secret: string,
  expect: { date: string; fp: string; segKey: string; textHash: string },
  blob: Buffer
): { pcm: Buffer; rate: number } | null {
  if (!Buffer.isBuffer(blob) || blob.length < 36 || !blob.subarray(0, 4).equals(MAGIC)) return null;
  // Current key first; the legacy (pre-FEED_BACKUP_PEPPER) key only when a pepper is set.
  for (const key of feedCipherKeys(secret)) {
    const out = decryptSegmentWithKey(key, expect, blob);
    if (out) return out;
  }
  return null;
}

function decryptSegmentWithKey(
  key: Buffer,
  expect: { date: string; fp: string; segKey: string; textHash: string },
  blob: Buffer
): { pcm: Buffer; rate: number } | null {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(4, 16));
    decipher.setAAD(Buffer.from(`aicall-lecture-seg:${expect.date}:${expect.fp}:${expect.segKey}`, 'utf8'));
    decipher.setAuthTag(blob.subarray(blob.length - 16));
    const pt = Buffer.concat([decipher.update(blob.subarray(16, blob.length - 16)), decipher.final()]);
    if (pt.length < 4) return null;
    const headerLen = pt.readUInt32BE(0);
    if (headerLen <= 0 || 4 + headerLen > pt.length) return null;
    const h = JSON.parse(pt.subarray(4, 4 + headerLen).toString('utf8')) as SegHeader;
    const pcm = pt.subarray(4 + headerLen);
    if (
      !h ||
      h.v !== 1 ||
      h.date !== expect.date ||
      h.fp !== expect.fp ||
      h.segKey !== expect.segKey ||
      h.textHash !== expect.textHash ||
      !Number.isInteger(h.rate) ||
      h.rate < 8000 ||
      h.rate > 96000 ||
      h.samples * 2 !== pcm.length ||
      pcm.length === 0 ||
      pcm.length % 2 !== 0
    ) {
      return null;
    }
    return { pcm, rate: h.rate };
  } catch {
    return null;
  }
}

export function splitSegBlob(blob: Buffer): string[] {
  const parts: string[] = [];
  for (let off = 0; off < blob.length; off += SEG_PART_RAW_BYTES) {
    parts.push(blob.subarray(off, off + SEG_PART_RAW_BYTES).toString('base64'));
  }
  return parts;
}

export function createFeedSegStore(
  secret: string,
  opts: { fetchFn?: typeof fetch; now?: () => number } = {}
): LectureSegStore | null {
  if (!secret) return null;
  if (!firestoreDocUrl(`feeds/${feedDocId(secret)}/seg/0_0`)) return null;
  const fetchFn = opts.fetchFn ?? fetch;
  const nowFn = opts.now ?? Date.now;
  const docId = feedDocId(secret);
  let disabledUntil = 0;
  let queue: Array<() => Promise<void>> = [];
  let active = 0;
  let idleWaiters: Array<() => void> = [];
  let ac = new AbortController();
  let probeErrors = 0;

  const urlFor = (slot: number, part: number) => firestoreDocUrl(`feeds/${docId}/seg/${slot}_${part}`);

  const disable = (why: string) => {
    if (nowFn() >= disabledUntil) console.warn('[LectureSegStore] off for 30m:', why);
    disabledUntil = nowFn() + SEG_DISABLE_MS;
  };

  const settle = () => {
    if (active === 0 && queue.length === 0) {
      const w = idleWaiters;
      idleWaiters = [];
      for (const f of w) f();
    }
  };
  const pump = () => {
    while (active < 2 && queue.length > 0) {
      const task = queue.shift()!;
      active += 1;
      void task()
        .catch(() => {})
        .finally(() => {
          active -= 1;
          pump();
          settle();
        });
    }
  };

  /**
   * Cheap freshness probe (only `n` + `updatedAt` come back, a few hundred bytes): slots are overwritten daily
   * and carry no date in their path, so yesterday's blobs would otherwise be downloaded in full (up to ~17 MB)
   * only to fail authentication. A blob written before this lecture's day began is a miss.
   */
  async function probeSlot(
    date: string,
    slot: number,
    signal?: AbortSignal
  ): Promise<'fresh' | 'miss' | 'error'> {
    const url = urlFor(slot, 0);
    if (!url) return 'error';
    try {
      const timeout = AbortSignal.timeout(SEG_FETCH_TIMEOUT_MS);
      const sep = url.includes('?') ? '&' : '?';
      const res = await fetchFn(`${url}${sep}mask.fieldPaths=n&mask.fieldPaths=updatedAt`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.status === 404) {
        await (res as any).body?.cancel?.().catch?.(() => {});
        return 'miss';
      }
      if (res.status === 403) {
        disable('403');
        return 'error';
      }
      if (!res.ok) return 'error';
      const json: any = await res.json();
      const at = Date.parse(json?.fields?.updatedAt?.stringValue ?? '');
      const dayStart = Date.parse(`${date}T00:00:00+09:00`);
      if (!Number.isFinite(at) || !Number.isFinite(dayStart)) return 'miss';
      return at >= dayStart && at < dayStart + 36 * 3_600_000 ? 'fresh' : 'miss';
    } catch {
      return 'error';
    }
  }

  async function fetchPart(
    date: string,
    slot: number,
    part: number,
    signal?: AbortSignal
  ): Promise<{ status: 'ok'; data: string; n: number } | { status: 'miss' } | { status: 'error' }> {
    const url = urlFor(slot, part);
    if (!url) return { status: 'error' };
    try {
      const timeout = AbortSignal.timeout(SEG_FETCH_TIMEOUT_MS);
      const res = await fetchFn(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (res.status === 404) {
        await (res as any).body?.cancel?.().catch?.(() => {});
        return { status: 'miss' };
      }
      if (res.status === 403) {
        disable('403');
        return { status: 'error' };
      }
      if (!res.ok) return { status: 'error' };
      const json: any = await res.json();
      const data = json?.fields?.data?.stringValue;
      const n = Number(json?.fields?.n?.integerValue);
      if (typeof data !== 'string' || !data || !Number.isInteger(n) || n < 1 || n > SEG_PART_MAX) {
        return { status: 'miss' };
      }
      return { status: 'ok', data, n };
    } catch {
      return { status: 'error' };
    }
  }

  async function restoreOne(
    date: string,
    fp: string,
    w: SegWant,
    destDir: string,
    fileFor: (w: SegWant) => string,
    signal?: AbortSignal
  ): Promise<boolean> {
    const probe = await probeSlot(date, w.slot, signal);
    if (signal?.aborted) return false; // a cancelled job is not a Firestore problem
    if (probe !== 'error') probeErrors = 0;
    if (probe === 'error') {
      // 5xx / timeouts: a few in a row mean Firestore is struggling; stop spending the job budget on it.
      probeErrors += 1;
      if (probeErrors >= 3) {
        probeErrors = 0;
        disable('probe errors');
      }
    }
    if (probe !== 'fresh') return false;
    const first = await fetchPart(date, w.slot, 0, signal);
    if (first.status !== 'ok') return false;
    const datas = [first.data];
    for (let p = 1; p < first.n; p++) {
      const r = await fetchPart(date, w.slot, p, signal);
      if (r.status !== 'ok' || r.n !== first.n) return false;
      datas.push(r.data);
    }
    const blob = Buffer.concat(datas.map((d) => Buffer.from(d, 'base64')));
    const dec = decryptSegment(secret, { date, fp, segKey: w.segKey, textHash: w.textHash }, blob);
    // The segment cache holds 24 kHz PCM only; a blob written at any other rate is a miss.
    if (!dec || dec.rate !== SEG_CACHE_RATE) return false;
    const file = path.join(destDir, fileFor(w));
    const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(tmp, dec.pcm);
      fs.renameSync(tmp, file);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return false;
    }
  }

  return {
    async prefetch(date, fp, wants, destDir, fileFor, signal) {
      if (!DATE_RE.test(date) || nowFn() < disabledUntil) return 0;
      const missing = wants.filter((w) => {
        try {
          return !fs.existsSync(path.join(destDir, fileFor(w)));
        } catch {
          return true;
        }
      });
      let restored = 0;
      let next = 0;
      const run = async () => {
        while (next < missing.length && nowFn() >= disabledUntil && !signal?.aborted) {
          const w = missing[next++];
          if (await restoreOne(date, fp, w, destDir, fileFor, signal)) restored += 1;
        }
      };
      await Promise.all([run(), run(), run()]);
      return restored;
    },

    put(date, fp, want, pcm, rate) {
      if (!DATE_RE.test(date) || nowFn() < disabledUntil) return;
      if (want.slot < 0 || want.slot >= SEG_SLOT_MAX || pcm.length < 2) return;
      const signal = ac.signal;
      queue.push(async () => {
        if (signal.aborted || nowFn() < disabledUntil) return;
        const blob = encryptSegment(
          secret,
          { v: 1, date, fp, segKey: want.segKey, textHash: want.textHash, rate, samples: Math.floor(pcm.length / 2) },
          pcm
        );
        const parts = splitSegBlob(blob);
        if (parts.length === 0 || parts.length > SEG_PART_MAX) return;
        // Part 0 last: a half-written segment never looks complete (decryption would fail anyway).
        for (let p = parts.length - 1; p >= 0; p--) {
          const url = urlFor(want.slot, p);
          if (!url || signal.aborted) return;
          try {
            const res = await fetchFn(url, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fields: {
                  data: { stringValue: parts[p] },
                  n: { integerValue: String(parts.length) },
                  updatedAt: { stringValue: new Date(nowFn()).toISOString() },
                },
              }),
              signal: AbortSignal.any([signal, AbortSignal.timeout(SEG_WRITE_TIMEOUT_MS)]),
            });
            if (res.status === 403) {
              disable('403');
              return;
            }
            if (!res.ok) {
              console.warn('[LectureSegStore] write failed:', res.status);
              return;
            }
          } catch (err: any) {
            if (!signal.aborted) console.warn('[LectureSegStore] write error:', err?.name || 'error');
            return;
          }
        }
      });
      pump();
    },

    async flush(timeoutMs) {
      if (active === 0 && queue.length === 0) return;
      await Promise.race([
        new Promise<void>((resolve) => idleWaiters.push(resolve)),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        }),
      ]);
    },

    cancel() {
      queue = [];
      try { ac.abort(); } catch { /* ignore */ }
      ac = new AbortController();
      settle();
    },
  };
}

const storeBySecret = new Map<string, LectureSegStore | null>();

/** One shared store per feed secret, so its upload queue and its "rules not deployed" back-off survive across feed requests. */
export function getFeedSegStore(secret: string): LectureSegStore | null {
  if (!secret || process.env.LECTURE_SEG_STORE === 'off') return null;
  if (!storeBySecret.has(secret)) storeBySecret.set(secret, createFeedSegStore(secret));
  return storeBySecret.get(secret) ?? null;
}
