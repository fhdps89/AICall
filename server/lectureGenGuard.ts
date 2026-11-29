/**
 * Single gate for morning lecture generation cost controls:
 * - Per-date lease lock (in-process + remote Firestore CAS) with a heartbeat: a lease whose holder
 *   stopped renewing (dead/redeployed server) is taken over after GEN_LEASE_STALE_MS instead of
 *   blocking the day for the whole TTL (2026-11-27 incident).
 * - Daily cap on SCRIPT generations (kind 'job', default 2, refund when billable Gemini calls === 0).
 *   Audio rebuilds (kind 'rebuild') reuse the saved script and are bounded separately
 *   (LECTURE_DAILY_REBUILD_CAP_DEFAULT) so a transient TTS timeout cannot consume the day (2026-11-26).
 * - Daily billable-call budget (callCount) as the cost backstop across both kinds.
 * - Cooldown on non-retryable errors (AUTH/QUOTA_DAILY/etc.; per-minute 429 is short).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AUDIO_ERROR_CODES,
  cooldownMsFor,
  retryableFor,
  type AudioErrorCode,
} from './lectureAudioError.ts';

export const LECTURE_DAILY_GEN_CAP_DEFAULT = 2;
export const GEN_LEASE_MARGIN_MS = 60_000;
/** Audio rebuilds per day (they reuse the saved script; bounded so a crash loop cannot run forever). */
export const LECTURE_DAILY_REBUILD_CAP_DEFAULT = 8;
/** Billable Gemini calls allowed per day = cap × this (a normal 6-minute lecture is ≈14–30 calls). */
export const LECTURE_DAILY_CALLS_PER_GEN = 40;
/** The holder renews `beatAt` every GEN_LEASE_BEAT_MS; a lease unrenewed for GEN_LEASE_STALE_MS is dead. */
export const GEN_LEASE_BEAT_MS = 60_000;
export const GEN_LEASE_STALE_MS = 150_000;
/** A remembered "foreign lease" skip is re-checked against the real lease after this long. */
export const GEN_LEASE_SKIP_RECHECK_MS = 30_000;
export const LECTURE_GEN_INSTANCE_ID = crypto.randomUUID();

export type GenKind = 'job' | 'rebuild';
export type GenSkipReason = 'daily_cap' | 'lease' | 'cooldown';

export interface GenLease {
  owner: string;
  token: string;
  kind: GenKind;
  until: string;
  /** Last heartbeat (ISO). Absent on leases written by older servers: only `until` applies then. */
  beatAt?: string;
}

export interface GenControl {
  /** Script generations today (kind 'job'). */
  genCount: number;
  /** Audio rebuilds started today. */
  rebuildCount?: number;
  /** Billable Gemini calls recorded at release today. */
  callCount?: number;
  /** Consecutive failed attempts since the last success (drives the retry ladder). */
  failStreak?: number;
  lease?: GenLease;
  cooldownUntil?: string;
  cooldownCode?: AudioErrorCode;
}

export interface GenSkip {
  reason: GenSkipReason;
  at: string;
  until: string | null;
}

export interface GenAcquireReq {
  owner: string;
  token: string;
  kind: GenKind;
  ttlMs: number;
  cap: number;
  now: number;
  ignoreCooldown: boolean;
  rebuildCap?: number;
  callBudget?: number;
}

export interface GenRenewReq {
  owner: string;
  token: string;
  kind: GenKind;
  until: string;
  now: number;
  /** The slot holds a remote lease it acquired: its absence means someone else finished the day (lost). */
  expectLease?: boolean;
  /** Billable calls made since the last heartbeat that has not been added to callCount yet (LG-14). */
  calls?: number;
}

export interface GenReleaseReq {
  token: string;
  /** Kind of the slot being released (default 'job'): decides which counter a refund returns to. */
  kind?: GenKind;
  /** Billable Gemini calls made by the slot, added to callCount. */
  calls?: number;
  /** A classified failure: counts toward failStreak. */
  failed?: boolean;
  /** The slot learned (via heartbeat) that another holder took over: only refund/calls apply. */
  fenced?: boolean;
  /** The slot holds a remote lease it acquired: that lease being gone means another holder finished the day. */
  expectLease?: boolean;
  refund: boolean;
  cooldownUntil?: string;
  cooldownCode?: AudioErrorCode;
  success: boolean;
}

export interface GenRemote {
  acquire(
    date: string,
    req: GenAcquireReq
  ): Promise<
    | { ok: true; gc: GenControl }
    | { ok: false; skip: GenSkip; gc: GenControl }
    | { ok: 'unavailable' }
  >;
  release(date: string, rel: GenReleaseReq): Promise<void>;
  /**
   * Heartbeat. 'lost' = another live holder owns the lease now (fence this job). Optional for old fakes.
   * The object form also reports the day's callCount after this heartbeat so the slot can check the budget.
   */
  renew?(date: string, req: GenRenewReq): Promise<RenewStatus | { status: RenewStatus; callCount?: number }>;
}

export type RenewStatus = 'ok' | 'lost' | 'unavailable';

export interface GenSlot {
  token: string;
  billable: { calls: number };
  /**
   * Set by `renew` once the day's billable calls (this slot's included) reach the call budget (LG-14):
   * the job must stop (`aborted = true`) instead of spending the next unit.
   */
  overBudget: boolean;
  /** Heartbeat; false when another holder took the lease over (the job must stop). */
  renew(now?: number): Promise<boolean>;
  release(o: {
    success: boolean;
    code?: AudioErrorCode;
    now?: number;
    /** Overrides the default cooldown for a non-retryable code (e.g. short per-minute 429). */
    cooldownMs?: number;
  }): Promise<void>;
}

export interface GenDiag {
  dailyGenCount: number;
  dailyGenCap: number;
  dailyRebuildCount?: number;
  dailyCallCount?: number;
  genSkipReason: GenSkipReason | null;
  genSkipAt: string | null;
  genBlockedUntil: string | null;
  genLeaseMode: 'firestore' | 'local' | null;
}

interface LocalGenFile extends GenControl {
  lastSkip?: GenSkip;
  leaseMode?: 'firestore' | 'local';
}

const CODE_SET = new Set<string>(AUDIO_ERROR_CODES);
const SKIP_REASON_SET = new Set<string>(['daily_cap', 'lease', 'cooldown']);
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function validIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 40) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function boundedCount(v: unknown, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.trunc(v))) : 0;
}

function nextMidnightKstIso(now: number): string {
  const kstMs = now + 9 * 3_600_000;
  const nextKstMidnightMs = (Math.floor(kstMs / 86_400_000) + 1) * 86_400_000;
  return new Date(nextKstMidnightMs - 9 * 3_600_000).toISOString();
}

export function lectureDailyGenCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env?.LECTURE_DAILY_GEN_CAP;
  if (typeof raw !== 'string') return LECTURE_DAILY_GEN_CAP_DEFAULT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return LECTURE_DAILY_GEN_CAP_DEFAULT;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : LECTURE_DAILY_GEN_CAP_DEFAULT;
}

export function lectureDailyRebuildCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env?.LECTURE_DAILY_REBUILD_CAP;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return LECTURE_DAILY_REBUILD_CAP_DEFAULT;
  const n = Number(raw.trim());
  return n >= 1 && n <= 50 ? n : LECTURE_DAILY_REBUILD_CAP_DEFAULT;
}

/** A lease blocks others only while it is unexpired AND its holder is still heartbeating. */
export function isGenLeaseLive(lease: GenLease, now: number): boolean {
  const untilMs = Date.parse(lease.until);
  if (!Number.isFinite(untilMs) || untilMs <= now) return false;
  if (lease.beatAt) {
    const beatMs = Date.parse(lease.beatAt);
    if (Number.isFinite(beatMs) && now - beatMs > GEN_LEASE_STALE_MS) return false;
  }
  return true;
}

export function sanitizeGenControl(raw: unknown): GenControl {
  if (!raw || typeof raw !== 'object') return { genCount: 0 };
  const r = raw as Record<string, unknown>;
  const genCount =
    typeof r.genCount === 'number' && Number.isFinite(r.genCount)
      ? Math.max(0, Math.min(100, Math.trunc(r.genCount)))
      : 0;
  const rebuildCount = boundedCount(r.rebuildCount, 100);
  const callCount = boundedCount(r.callCount, 100_000);
  const failStreak = boundedCount(r.failStreak, 50);

  let lease: GenLease | undefined;
  if (r.lease && typeof r.lease === 'object') {
    const l = r.lease as Record<string, unknown>;
    const owner = typeof l.owner === 'string' && SAFE_ID_RE.test(l.owner) ? l.owner : undefined;
    const token = typeof l.token === 'string' && SAFE_ID_RE.test(l.token) ? l.token : undefined;
    const kind: GenKind | undefined = l.kind === 'job' || l.kind === 'rebuild' ? l.kind : undefined;
    const until = validIso(l.until);
    const beatAt = validIso(l.beatAt);
    if (owner && token && kind && until) {
      lease = { owner, token, kind, until, ...(beatAt ? { beatAt } : {}) };
    }
  }

  const cooldownUntil = validIso(r.cooldownUntil);
  const cooldownCode =
    typeof r.cooldownCode === 'string' && CODE_SET.has(r.cooldownCode)
      ? (r.cooldownCode as AudioErrorCode)
      : undefined;

  return {
    genCount,
    ...(rebuildCount ? { rebuildCount } : {}),
    ...(callCount ? { callCount } : {}),
    ...(failStreak ? { failStreak } : {}),
    ...(lease ? { lease } : {}),
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(cooldownUntil && cooldownCode ? { cooldownCode } : {}),
  };
}

export function decideGenAcquire(
  gc: GenControl,
  req: GenAcquireReq
): { ok: true; next: GenControl } | { ok: false; skip: GenSkip } {
  const at = new Date(req.now).toISOString();

  if (gc.lease && gc.lease.owner !== req.owner && isGenLeaseLive(gc.lease, req.now)) {
    return {
      ok: false,
      skip: {
        reason: 'lease',
        at,
        until: new Date(Date.parse(gc.lease.until)).toISOString(),
      },
    };
  }

  if (!req.ignoreCooldown && gc.cooldownUntil) {
    const cdMs = Date.parse(gc.cooldownUntil);
    if (Number.isFinite(cdMs) && cdMs > req.now) {
      return {
        ok: false,
        skip: {
          reason: 'cooldown',
          at,
          until: new Date(cdMs).toISOString(),
        },
      };
    }
  }

  const capSkip: GenSkip = {
    reason: 'daily_cap',
    at,
    until: nextMidnightKstIso(req.now),
  };
  const callBudget = genCallBudget(req);
  if ((gc.callCount ?? 0) >= callBudget) return { ok: false, skip: capSkip };
  if (req.kind === 'rebuild') {
    if ((gc.rebuildCount ?? 0) >= (req.rebuildCap ?? LECTURE_DAILY_REBUILD_CAP_DEFAULT)) {
      return { ok: false, skip: capSkip };
    }
  } else if (gc.genCount >= req.cap) {
    return { ok: false, skip: capSkip };
  }

  const next: GenControl = {
    ...gc,
    ...(req.kind === 'rebuild'
      ? { rebuildCount: (gc.rebuildCount ?? 0) + 1 }
      : { genCount: gc.genCount + 1 }),
    lease: {
      owner: req.owner,
      token: req.token,
      kind: req.kind,
      until: new Date(req.now + req.ttlMs).toISOString(),
      beatAt: at,
    },
  };
  return { ok: true, next };
}

/**
 * Heartbeat: refresh our own lease's `beatAt`. Another token on the lease means someone took it over
 * (fenced → `ok: false`). No lease at all (released already, or never written because the store was
 * unreachable at acquire) is never re-created: that would resurrect a released lease as a zombie.
 */
export function applyGenRenew(
  gc: GenControl,
  req: GenRenewReq
): { ok: true; next: GenControl; write: boolean } | { ok: false } {
  if (!gc.lease) return req.expectLease ? { ok: false } : { ok: true, next: gc, write: false };
  if (gc.lease.token !== req.token) return { ok: false };
  const calls = Math.max(0, Math.trunc(req.calls ?? 0));
  return {
    ok: true,
    write: true,
    next: {
      ...gc,
      ...(calls > 0 ? { callCount: Math.min(100_000, (gc.callCount ?? 0) + calls) } : {}),
      lease: { ...gc.lease, beatAt: new Date(req.now).toISOString() },
    },
  };
}

/** The call budget a slot of this request runs under (same formula as the acquire check). */
export function genCallBudget(req: Pick<GenAcquireReq, 'callBudget' | 'cap'>): number {
  return req.callBudget ?? req.cap * LECTURE_DAILY_CALLS_PER_GEN;
}

export function applyGenRelease(gc: GenControl, rel: GenReleaseReq): GenControl {
  const next: GenControl = { ...gc };
  const calls = Math.max(0, Math.trunc(rel.calls ?? 0));
  if (calls > 0) next.callCount = Math.min(100_000, (next.callCount ?? 0) + calls);
  if (rel.refund) {
    if (rel.kind === 'rebuild') {
      const rc = Math.max(0, (next.rebuildCount ?? 0) - 1);
      if (rc) next.rebuildCount = rc;
      else delete next.rebuildCount;
    } else {
      next.genCount = Math.max(0, next.genCount - 1);
    }
  }
  // Fenced: another holder owns the lease now. The refund (our own unused acquisition) and the
  // billed calls above are ours, but our outcome (cooldown, streak, lease) must not overwrite the
  // live holder's state.
  if (rel.fenced || (rel.expectLease && !next.lease) || (next.lease && next.lease.token !== rel.token)) return next;
  if (rel.success) {
    delete next.cooldownUntil;
    delete next.cooldownCode;
    delete next.failStreak;
  } else {
    if (rel.failed) next.failStreak = Math.min(50, (next.failStreak ?? 0) + 1);
    if (rel.cooldownUntil) {
      next.cooldownUntil = rel.cooldownUntil;
      if (rel.cooldownCode) next.cooldownCode = rel.cooldownCode;
      else delete next.cooldownCode;
    }
  }
  if (next.lease?.token === rel.token) {
    delete next.lease;
  }
  return next;
}

/** Counters only grow within a day, so the larger of local and remote is the truth. */
function mergeCounters(a: GenControl, b: GenControl): Pick<GenControl, 'genCount' | 'rebuildCount' | 'callCount'> {
  const rebuildCount = Math.max(a.rebuildCount ?? 0, b.rebuildCount ?? 0);
  const callCount = Math.max(a.callCount ?? 0, b.callCount ?? 0);
  return {
    genCount: Math.max(a.genCount, b.genCount),
    ...(rebuildCount ? { rebuildCount } : {}),
    ...(callCount ? { callCount } : {}),
  };
}

function genFilePath(dir: string, date: string): string {
  return path.join(dir, `${date}.gen.json`);
}

function sanitizeLastSkip(raw: unknown): GenSkip | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.reason !== 'string' || !SKIP_REASON_SET.has(r.reason)) return undefined;
  const at = validIso(r.at);
  if (!at) return undefined;
  const until = r.until === null ? null : validIso(r.until) ?? null;
  return { reason: r.reason as GenSkipReason, at, until };
}

function readLocalGenFile(dir: string, date: string): LocalGenFile {
  try {
    const raw = JSON.parse(fs.readFileSync(genFilePath(dir, date), 'utf8')) as Record<string, unknown>;
    const gc = sanitizeGenControl(raw);
    const lastSkip = sanitizeLastSkip(raw?.lastSkip);
    const leaseMode = raw?.leaseMode === 'firestore' || raw?.leaseMode === 'local' ? raw.leaseMode : undefined;
    return {
      ...gc,
      ...(lastSkip ? { lastSkip } : {}),
      ...(leaseMode ? { leaseMode } : {}),
    };
  } catch {
    return { genCount: 0 };
  }
}

function writeLocalGenFile(dir: string, date: string, data: LocalGenFile): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = genFilePath(dir, date);
  const tmp = `${target}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** A previous process's in-process lease cannot outlive that process. */
function dropDeadLocalLease(local: LocalGenFile): LocalGenFile {
  if (local.leaseMode !== 'local') return local;
  const leaseStale = Boolean(local.lease && local.lease.owner !== LECTURE_GEN_INSTANCE_ID);
  const skipStale = local.lastSkip?.reason === 'lease';
  if (!leaseStale && !skipStale) return local;
  const next: LocalGenFile = { ...local };
  if (leaseStale) delete next.lease;
  if (skipStale) delete next.lastSkip;
  return next;
}

export function peekGenGate(
  dir: string,
  date: string,
  now = Date.now(),
  opts: { ignoreCooldown?: boolean; kind?: GenKind } = {}
): GenSkip | null {
  const local = dropDeadLocalLease(readLocalGenFile(dir, date));
  if (local.lastSkip?.reason === 'lease' && local.lastSkip.until) {
    const untilMs = Date.parse(local.lastSkip.until);
    const atMs = Date.parse(local.lastSkip.at);
    // Re-check the real lease soon: the holder may have finished or died since we last looked.
    const recheckMs = Number.isFinite(atMs) ? atMs + GEN_LEASE_SKIP_RECHECK_MS : untilMs;
    if (Number.isFinite(untilMs) && Math.min(untilMs, recheckMs) > now) {
      return local.lastSkip;
    }
  }
  const d = decideGenAcquire(sanitizeGenControl(local), {
    owner: LECTURE_GEN_INSTANCE_ID,
    token: 'peek',
    kind: opts.kind ?? 'job',
    ttlMs: 0,
    cap: lectureDailyGenCap(),
    rebuildCap: lectureDailyRebuildCap(),
    now,
    ignoreCooldown: Boolean(opts.ignoreCooldown),
  });
  return d.ok ? null : d.skip;
}

function makeSlot(
  dir: string,
  date: string,
  req: GenAcquireReq,
  remote?: GenRemote | null,
  remoteAcquired = false
): GenSlot {
  const token = req.token;
  const billable = { calls: 0 };
  let released = false;
  let fenced = false;
  // Calls already added to callCount by heartbeats, per store: release adds only the rest (LG-14).
  let localReported = 0;
  let remoteReported = 0;
  let renewInFlight: Promise<void> | null = null;
  const until = new Date(req.now + req.ttlMs).toISOString();
  const budget = genCallBudget(req);
  const slot: GenSlot = {
    token,
    billable,
    overBudget: false,
    renew: async (nowOverride?: number) => {
      if (released) return !fenced;
      if (fenced) return false;
      const now = nowOverride ?? Date.now();
      const total = slot.billable.calls;
      const rr: GenRenewReq = { owner: req.owner, token, kind: req.kind, until, now, ...(remoteAcquired ? { expectLease: true } : {}) };
      const cur = readLocalGenFile(dir, date);
      const localRes = applyGenRenew(sanitizeGenControl(cur), { ...rr, expectLease: false, calls: total - localReported });
      let dayCalls = cur.callCount ?? 0;
      if (localRes.ok && localRes.write) {
        writeLocalGenFile(dir, date, {
          ...localRes.next,
          ...(cur.leaseMode ? { leaseMode: cur.leaseMode } : {}),
          ...(cur.lastSkip ? { lastSkip: cur.lastSkip } : {}),
        });
        localReported = total;
        dayCalls = localRes.next.callCount ?? 0;
      }
      let remoteLost = false;
      if (remote?.renew) {
        const renewRemote = remote.renew;
        // Gate r1: release() awaits this whole step (including the remoteReported update), so it never sends the
        // same call increment to the remote counter a second time.
        const step = (async () => {
          try {
            const raw = await renewRemote(date, { ...rr, calls: total - remoteReported });
            const status = typeof raw === 'string' ? raw : raw.status;
            if (status === 'ok') {
              remoteReported = total;
              if (typeof raw === 'object' && typeof raw.callCount === 'number') dayCalls = Math.max(dayCalls, raw.callCount);
            }
            remoteLost = status === 'lost';
          } catch (err: any) {
            console.warn('[lecture] remote gen renew failed:', err?.name || 'error');
          }
        })();
        renewInFlight = step;
        await step;
        if (renewInFlight === step) renewInFlight = null;
      }
      // Local file is only authoritative without a remote lease (it may hold a stale copy otherwise).
      if (remoteLost || (!remote?.renew && !localRes.ok)) {
        fenced = true;
        return false;
      }
      // Budget was only checked at acquire; a job that keeps calling past it is stopped here (LG-14).
      if (dayCalls >= budget) slot.overBudget = true;
      return true;
    },
    release: async (o) => {
      if (released) return;
      released = true;
      const relNow = o.now ?? Date.now();
      const calls = slot.billable.calls;
      const refund = calls === 0;
      const cooldownUntil =
        !o.success && o.code && !retryableFor(o.code)
          ? new Date(relNow + (o.cooldownMs ?? cooldownMsFor(o.code))).toISOString()
          : undefined;
      const rel: GenReleaseReq = {
        token,
        kind: req.kind,
        calls,
        refund,
        success: o.success,
        ...(!o.success && o.code ? { failed: true } : {}),
        ...(fenced ? { fenced: true } : {}),
        ...(cooldownUntil ? { cooldownUntil, cooldownCode: o.code } : {}),
      };

      const cur = readLocalGenFile(dir, date);
      const nextGc = applyGenRelease(sanitizeGenControl(cur), { ...rel, calls: Math.max(0, calls - localReported) });
      const nextLocal: LocalGenFile = {
        ...nextGc,
        ...(cur.leaseMode ? { leaseMode: cur.leaseMode } : {}),
      };
      writeLocalGenFile(dir, date, nextLocal);

      if (remote) {
        if (renewInFlight) await renewInFlight; // a renew in flight may still move remoteReported
        const remoteRel = { ...rel, calls: Math.max(0, calls - remoteReported) };
        try {
          await remote.release(date, remoteAcquired ? { ...remoteRel, expectLease: true } : remoteRel);
        } catch (err: any) {
          console.warn('[lecture] remote gen release failed:', err?.name || 'error');
        }
      }
    },
  };
  return slot;
}

/** Consecutive failed attempts today (0 after a success). Drives the retry cooldown ladder. */
export function genFailStreak(dir: string, date: string): number {
  return readLocalGenFile(dir, date).failStreak ?? 0;
}

export function acquireGenSlotSync(
  dir: string,
  date: string,
  opts: {
    kind: GenKind;
    ttlMs: number;
    now?: number;
    ignoreCooldown?: boolean;
  }
): { ok: true; slot: GenSlot } | { ok: false; skip: GenSkip } {
  const now = opts.now ?? Date.now();
  const cap = lectureDailyGenCap();
  const token = crypto.randomUUID();
  const req: GenAcquireReq = {
    owner: LECTURE_GEN_INSTANCE_ID,
    token,
    kind: opts.kind,
    ttlMs: opts.ttlMs,
    cap,
    rebuildCap: lectureDailyRebuildCap(),
    now,
    ignoreCooldown: Boolean(opts.ignoreCooldown),
  };

  const local = dropDeadLocalLease(readLocalGenFile(dir, date));
  const localGc = sanitizeGenControl(local);
  const d = decideGenAcquire(localGc, req);
  if (!d.ok) {
    writeLocalGenFile(dir, date, {
      ...localGc,
      ...(local.leaseMode ? { leaseMode: local.leaseMode } : {}),
      lastSkip: d.skip,
    });
    return { ok: false, skip: d.skip };
  }

  writeLocalGenFile(dir, date, {
    ...d.next,
    leaseMode: 'local',
  });
  return { ok: true, slot: makeSlot(dir, date, req) };
}

export async function acquireGenSlot(
  dir: string,
  date: string,
  opts: {
    kind: GenKind;
    ttlMs: number;
    now?: number;
    ignoreCooldown?: boolean;
    remote?: GenRemote | null;
  }
): Promise<{ ok: true; slot: GenSlot } | { ok: false; skip: GenSkip }> {
  const now = opts.now ?? Date.now();
  const cap = lectureDailyGenCap();
  const token = crypto.randomUUID();
  const req: GenAcquireReq = {
    owner: LECTURE_GEN_INSTANCE_ID,
    token,
    kind: opts.kind,
    ttlMs: opts.ttlMs,
    cap,
    rebuildCap: lectureDailyRebuildCap(),
    now,
    ignoreCooldown: Boolean(opts.ignoreCooldown),
  };

  const local = dropDeadLocalLease(readLocalGenFile(dir, date));
  const localGc = sanitizeGenControl(local);
  const d = decideGenAcquire(localGc, req);
  if (!d.ok) {
    writeLocalGenFile(dir, date, {
      ...localGc,
      ...(local.leaseMode ? { leaseMode: local.leaseMode } : {}),
      lastSkip: d.skip,
    });
    return { ok: false, skip: d.skip };
  }

  let leaseMode: 'firestore' | 'local' = 'local';
  let remoteGc: GenControl | undefined;
  if (opts.remote) {
    let r: Awaited<ReturnType<GenRemote['acquire']>>;
    try {
      r = await opts.remote.acquire(date, req);
    } catch (err: any) {
      console.warn('[lecture] remote gen acquire failed:', err?.name || 'error');
      r = { ok: 'unavailable' };
    }
    if (r.ok === false) {
      const mergedCooldownUntil = r.gc.cooldownUntil ?? localGc.cooldownUntil;
      const mergedCooldownCode = r.gc.cooldownUntil ? r.gc.cooldownCode : localGc.cooldownCode;
      writeLocalGenFile(dir, date, {
        ...localGc,
        ...mergeCounters(localGc, r.gc),
        ...(mergedCooldownUntil ? { cooldownUntil: mergedCooldownUntil } : {}),
        ...(mergedCooldownUntil && mergedCooldownCode ? { cooldownCode: mergedCooldownCode } : {}),
        leaseMode: 'firestore',
        lastSkip: r.skip,
      });
      return { ok: false, skip: r.skip };
    }
    if (r.ok === 'unavailable') {
      // Fail closed (LG-06): a remote lease is configured, so "could not reach it" is not "nobody holds it".
      // Going on with the local lease alone would let every instance (or a restarted one with an empty .data/)
      // bill a full generation. Skip briefly and look again; the local lease mode is only for no remote at all.
      const skip: GenSkip = {
        reason: 'lease',
        at: new Date(now).toISOString(),
        until: new Date(now + GEN_LEASE_SKIP_RECHECK_MS).toISOString(),
      };
      writeLocalGenFile(dir, date, {
        ...localGc,
        leaseMode: 'firestore',
        lastSkip: skip,
      });
      return { ok: false, skip };
    }
    if (r.ok === true) {
      leaseMode = 'firestore';
      remoteGc = r.gc;
    }
  }

  const local2 = dropDeadLocalLease(readLocalGenFile(dir, date));
  const local2Gc = sanitizeGenControl(local2);
  const d2 = decideGenAcquire(local2Gc, req);
  if (!d2.ok) {
    writeLocalGenFile(dir, date, {
      ...local2Gc,
      leaseMode,
      lastSkip: d2.skip,
    });
    if (remoteGc && opts.remote) {
      try {
        await opts.remote.release(date, { token, kind: opts.kind, refund: true, success: false });
      } catch (err: any) {
        console.warn('[lecture] remote gen release failed:', err?.name || 'error');
      }
    }
    return { ok: false, skip: d2.skip };
  }

  const nextState: LocalGenFile = {
    ...d2.next,
    ...(remoteGc ? mergeCounters(d2.next, remoteGc) : {}),
    // The remote doc is the shared truth for the retry ladder (a restarted server starts with no local file).
    ...(remoteGc ? (remoteGc.failStreak ? { failStreak: remoteGc.failStreak } : { failStreak: undefined }) : {}),
    leaseMode,
  };
  writeLocalGenFile(dir, date, nextState);

  return { ok: true, slot: makeSlot(dir, date, req, opts.remote, leaseMode === 'firestore') };
}

export function readGenDiag(dir: string, date: string, now = Date.now()): GenDiag {
  const local = readLocalGenFile(dir, date);
  const dailyGenCap = lectureDailyGenCap();
  const activeSkip =
    peekGenGate(dir, date, now, { ignoreCooldown: false }) ??
    peekGenGate(dir, date, now, { ignoreCooldown: false, kind: 'rebuild' });

  let genSkipReason: GenSkipReason | null = null;
  let genSkipAt: string | null = null;
  let genBlockedUntil: string | null = null;

  if (activeSkip) {
    genSkipReason = activeSkip.reason;
    genSkipAt =
      local.lastSkip && local.lastSkip.reason === activeSkip.reason
        ? local.lastSkip.at
        : activeSkip.at;
    genBlockedUntil = activeSkip.until;
  }

  return {
    dailyGenCount: local.genCount,
    dailyGenCap,
    ...(local.rebuildCount ? { dailyRebuildCount: local.rebuildCount } : {}),
    ...(local.callCount ? { dailyCallCount: local.callCount } : {}),
    genSkipReason,
    genSkipAt,
    genBlockedUntil,
    genLeaseMode: local.leaseMode ?? null,
  };
}
