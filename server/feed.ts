/**
 * B-8 Grok Bot feed (no scheduler server).
 * The app (logged in) syncs {feedSecret, quizCount, candidate mistakes} to the server.
 * GET /feed/{secret}/today[.json] needs only the secret; after 05:00 KST if there is no
 * lecture today and there are candidates, generation starts right there.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { GoogleGenAI } from '@google/genai';
import {
  DATA_DIR,
  kstToday,
  readLectureState,
  startLectureJob,
  restoreReadyLecture,
  lectureAudioPath,
  lectureJobEpoch,
  lectureRebuildInFlight,
  lectureRegenerating,
  installRestoredLectureAudio,
  installBackupLectureWithoutAudio,
  recordLectureBackupResult,
  retryCooldownUntilMs,
  maxCreatedAtIso,
  lectureGenDiag,
  lectureInputIdSet,
  markLectureDelivered,
  peekLectureGenGate,
  previousLectureInputLocal,
  previousLectureInputOf,
  PREVIOUS_LECTURE_LOOKBACK_DAYS,
  LECTURE_AUDIO_MISSING,
} from './lecture.ts';
import type { LectureMistakeInput, LectureState, LectureSynthesizeFn } from './lecture.ts';
import type { GenRemote, GenSkipReason } from './lectureGenGuard.ts';
import { getFeedSegStore, type LectureSegStore } from './lectureSegStore.ts';
import { safeEqual } from './auth.ts';
import {
  createFeedGenRemote,
  loadFeedBackup,
  loadLectureBackup,
  persistLectureBackups,
  saveLectureBackup,
  saveLectureFailureBackup,
  type FeedBackup,
} from './feedStore.ts';
import { loadLectureAudioChunks, type LoadLectureAudioResult } from './lectureAudioBackup.ts';
import {
  sanitizeAudioBackupResult,
  sanitizeAudioError,
  type AudioBackupResult,
  type LectureAudioError,
} from './lectureAudioError.ts';
import { fetchUserFeedSecret, setUserKeyFromFeed } from './userKey.ts';

const FEED_FILE = path.join(DATA_DIR, 'feed.json');
const FAILED_RETRY_COOLDOWN_MS = 30 * 60 * 1000;
export const FEED_START_HOUR_KST = 5;
export const FEED_DELIVERY_CUTOFF_MIN = 7 * 60 + 30;

export function feedDeliveryCutoffMin(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env?.FEED_DELIVERY_CUTOFF_MIN;
  if (typeof raw !== 'string') return FEED_DELIVERY_CUTOFF_MIN;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return FEED_DELIVERY_CUTOFF_MIN;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 0 && n <= 1439 ? n : FEED_DELIVERY_CUTOFF_MIN;
}

export function isBeforeFeedStartKst(now = Date.now()): boolean {
  return new Date(now + 9 * 3600e3).getUTCHours() < FEED_START_HOUR_KST;
}

export function isAfterFeedDeliveryCutoffKst(now: Date | number = Date.now()): boolean {
  const ms = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(ms)) return false;
  const kst = new Date(ms + 9 * 3600e3);
  const minOfDay = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  return minOfDay >= feedDeliveryCutoffMin();
}

export interface FeedSyncState {
  uid: string;
  secret: string;
  quizCount: number;
  newMistakes: LectureMistakeInput[];
  reviewMistakes: LectureMistakeInput[];
  syncedAt: string;
  autoRegenerate?: boolean;
  /** X-12: the lesson the next morning lecture can preview, as the app last reported it. */
  nextLesson?: NextLesson;
}

export interface NextLesson {
  goalId: string;
  lessonIndex: number;
  title: string;
}

/** The app's `nextLesson` (untrusted input): a short track id, a small positive integer and a bounded title, or undefined. */
export function sanitizeNextLesson(raw: unknown): NextLesson | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const goalId = typeof o.goalId === 'string' ? o.goalId.trim() : '';
  const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim() : '';
  const idx = typeof o.lessonIndex === 'number' ? o.lessonIndex : Number.NaN;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(goalId) || !title || !Number.isInteger(idx) || idx < 1 || idx > 200) return undefined;
  return { goalId, lessonIndex: idx, title: title.slice(0, 120) };
}

export function isValidFeedSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{24,128}$/.test(secret);
}

function readFeed(): FeedSyncState | null {
  try {
    return JSON.parse(fs.readFileSync(FEED_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

export function writeFeedSync(state: FeedSyncState): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FEED_FILE}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, FEED_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Returns the synced state only when the secret matches (constant-time). */
export function feedForSecret(secret: string): FeedSyncState | null {
  const st = readFeed();
  if (!st || !isValidFeedSecret(secret) || !safeEqual(st.secret, secret)) return null;
  return st;
}

/** Returns the local synced state when it belongs to uid and holds a valid secret. */
export function feedForUid(uid: string): FeedSyncState | null {
  const st = readFeed();
  if (!st || st.uid !== uid || !isValidFeedSecret(st.secret)) return null;
  return st;
}

export interface FeedForUidRestoringDeps {
  readFeedSecret?: (idToken: string, uid: string) => Promise<string | null>;
  loadFeed?: (secret: string) => Promise<FeedSyncState | null>;
}

/**
 * `feedForUid`, but on a fresh instance (no local feed.json) the feed state is restored first: the user's own ID
 * token reads `users/{uid}.feedSecret` and `loadFeedForSecret` restores the state from the Firestore backup.
 * The lecture routes need it so a new instance still takes the remote lease, the segment store and the backups.
 * Any read failure falls back to null (the routes then behave as before). Token and secret are never logged.
 */
export async function feedForUidRestoring(
  uid: string,
  idToken: string | undefined,
  deps: FeedForUidRestoringDeps = {}
): Promise<FeedSyncState | null> {
  const local = feedForUid(uid);
  if (local || !idToken) return local;
  try {
    const secret = await (deps.readFeedSecret || fetchUserFeedSecret)(idToken, uid);
    if (!secret || !isValidFeedSecret(secret)) return null;
    const restored = await (deps.loadFeed || loadFeedForSecret)(secret);
    return restored && restored.uid === uid ? restored : null;
  } catch (err: any) {
    console.warn('[feed] could not restore feed state for lecture:', String(err?.name || 'Error'));
    return null;
  }
}

/**
 * True when feed.json already holds a different secret of the same uid that was synced after this backup:
 * the backup belongs to a secret that was rotated away (its delete may have failed), so it must not restore
 * state or the user's key over the newer one (DL-04).
 */
export function isSupersededByLocalFeed(backupState: FeedSyncState): boolean {
  const cur = readFeed();
  if (!cur || cur.uid !== backupState.uid) return false;
  if (typeof cur.secret !== 'string' || typeof backupState.secret !== 'string') return false;
  if (safeEqual(cur.secret, backupState.secret)) return false;
  const curMs = Date.parse(cur.syncedAt || '');
  const backupMs = Date.parse(backupState.syncedAt || '');
  return Number.isFinite(curMs) && (!Number.isFinite(backupMs) || curMs > backupMs);
}

export const FEED_BACKUP_RECHECK_MS = 5 * 60 * 1000;
const feedBackupLastCheck = new Map<string, number>();

export function resetFeedBackupCheckCache(): void {
  feedBackupLastCheck.clear();
}

export class FeedBackupUnavailableError extends Error {
  constructor(message = 'Feed backup unavailable') {
    super(message);
    this.name = 'FeedBackupUnavailableError';
  }
}

export interface LoadFeedDeps {
  loadBackup?: (secret: string) => Promise<FeedBackup | null>;
  setUserKey?: (uid: string, key: string) => void;
  now?: number;
}

/**
 * Like feedForSecret, but a fresh server (empty .data/) restores the state, and the user's
 * Gemini key when it was backed up, from Firestore first. When local state exists, re-checks
 * the Firestore backup at most once per FEED_BACKUP_RECHECK_MS so stale packaged .data/ or
 * a missing in-memory key is recovered without hitting Firestore on every request.
 */
export async function loadFeedForSecret(
  secret: string,
  deps: LoadFeedDeps = {}
): Promise<FeedSyncState | null> {
  const local = feedForSecret(secret);
  if (!isValidFeedSecret(secret)) return null;
  const loadBackup = deps.loadBackup || loadFeedBackup;
  const setUserKey = deps.setUserKey || setUserKeyFromFeed;
  if (!local) {
    let backup: FeedBackup | null;
    try {
      backup = await loadBackup(secret);
    } catch (err: any) {
      const errName = String(err?.name || 'Error');
      const errMsg = String(err?.message || '').split(secret).join('[redacted]');
      console.warn('[feed] could not read Firestore backup:', errName, errMsg);
      throw new FeedBackupUnavailableError();
    }
    if (!backup) return null;
    if (isSupersededByLocalFeed(backup.state)) {
      console.warn('[feed] refused restore of a replaced feed secret (a newer one is synced)');
      return null;
    }
    writeFeedSync(backup.state);
    if (backup.apiKey) setUserKey(backup.state.uid, backup.apiKey);
    console.log('[feed] restored feed state from Firestore backup');
    return backup.state;
  }
  const now = deps.now ?? Date.now();
  const lastCheck = feedBackupLastCheck.get(secret);
  if (lastCheck !== undefined && now >= lastCheck && now - lastCheck < FEED_BACKUP_RECHECK_MS) {
    return local;
  }
  feedBackupLastCheck.set(secret, now);
  try {
    const backup = await loadBackup(secret);
    if (!backup?.state) return local;
    if (backup.apiKey && backup.state.uid === local.uid) {
      setUserKey(backup.state.uid, backup.apiKey);
    }
    const backupMs = Date.parse(backup.state.syncedAt || '');
    const freshLocal = feedForSecret(secret);
    const currentLocal = freshLocal ?? local;
    const localMs = Date.parse(currentLocal.syncedAt || '');
    if (Number.isFinite(backupMs) && (!Number.isFinite(localMs) || backupMs > localMs)) {
      writeFeedSync(backup.state);
      console.log('[feed] updated feed state from newer Firestore backup');
      return backup.state;
    }
    return currentLocal;
  } catch (err: any) {
    console.warn('[feed] could not recheck Firestore backup:', err?.message || err);
    return local;
  }
}

export interface FeedRouteResponse {
  set(field: string, value: string): this;
  status(code: number): this;
  json(body: unknown): unknown;
  send(body: unknown): unknown;
}

export interface LoadFeedRouteDeps extends LoadFeedDeps {
  loadFeed?: (secret: string, deps?: LoadFeedDeps) => Promise<FeedSyncState | null>;
  /** Remembers "no such secret" for a few minutes so repeated guesses skip Firestore (DL-05). Opt-in; the server passes one. */
  missCache?: { has(secret: string, now?: number): boolean; add(secret: string, now?: number): void };
}

/** Resolve feed state for public /feed/:secret/* routes, writing 404 or 503 Retry-After responses. */
export async function loadFeedForRoute(
  secret: string,
  res: FeedRouteResponse,
  deps: LoadFeedRouteDeps = {}
): Promise<FeedSyncState | null> {
  const load = deps.loadFeed || loadFeedForSecret;
  const cacheable = !!deps.missCache && isValidFeedSecret(secret);
  const now = deps.now ?? Date.now();
  if (cacheable && deps.missCache!.has(secret, now)) {
    res.status(404).send('Not found');
    return null;
  }
  try {
    const st = await load(secret, deps);
    if (!st) {
      // Only a definite "not found" is remembered; a Firestore failure throws below and is never cached.
      if (cacheable) deps.missCache!.add(secret, now);
      res.status(404).send('Not found');
      return null;
    }
    return st;
  } catch (err) {
    if (err instanceof FeedBackupUnavailableError) {
      res.set('Cache-Control', 'no-store').set('Retry-After', '30').status(503).json({ error: 'BACKUP_UNAVAILABLE' });
      return null;
    }
    throw err;
  }
}

/** Days (KST, today included) of delivered lectures that /api/feed/sync reports back to the app. */
export const FEED_DELIVERED_SYNC_DAYS = 3;
/** The box may report a delivery up to this many days after the lecture date. */
const FEED_DELIVERED_MAX_AGE_DAYS = 7;
const MAX_DELIVERED_REVIEW_IDS = 50;

export interface FeedDeliveredEntry {
  date: string;
  createdAt: string;
  reviewMistakeIds: string[];
}

function shiftKstDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86400e3).toISOString().slice(0, 10);
}

/**
 * Lectures of the last `days` KST days that the box already sent to Telegram, newest first. The app promotes the
 * review items of exactly this version once (X-07); `createdAt` lets it skip a lecture it holds in another version.
 */
export function listRecentDelivered(
  uid: string,
  today: string,
  days = FEED_DELIVERED_SYNC_DAYS,
  now = Date.now()
): FeedDeliveredEntry[] {
  const out: FeedDeliveredEntry[] = [];
  for (let i = 0; i < days; i++) {
    const date = shiftKstDate(today, -i);
    const lecture = readLectureState(uid, date, now);
    if (!lecture || lecture.status !== 'ready' || !lecture.deliveredAt || !lecture.createdAt) continue;
    const ids = (Array.isArray(lecture.reviewMistakeIds) ? lecture.reviewMistakeIds : []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200
    );
    out.push({ date, createdAt: lecture.createdAt, reviewMistakeIds: ids.slice(0, MAX_DELIVERED_REVIEW_IDS) });
  }
  return out;
}

export interface FeedDeliveredInput {
  date: string;
  createdAt: string;
  tgMessageId: string;
}

export type ParseFeedDeliveredResult =
  | { ok: true; value: FeedDeliveredInput }
  | { ok: false; error: 'BAD_REQUEST' | 'INVALID_DATE' | 'INVALID_CREATED_AT' | 'INVALID_TG_MESSAGE_ID' };

/** Validate the box's `{ date, createdAt, tgMessageId }` body. `today` is the KST date used for the range check. */
export function parseFeedDeliveredBody(body: unknown, today: string): ParseFeedDeliveredResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'BAD_REQUEST' };
  const { date, createdAt, tgMessageId } = body as Record<string, unknown>;
  if (
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(Date.parse(`${date}T00:00:00.000Z`)) ||
    shiftKstDate(date, 0) !== date ||
    date > today ||
    date < shiftKstDate(today, -FEED_DELIVERED_MAX_AGE_DAYS)
  ) {
    return { ok: false, error: 'INVALID_DATE' };
  }
  if (typeof createdAt !== 'string' || createdAt.length < 20 || createdAt.length > 40 || !Number.isFinite(Date.parse(createdAt))) {
    return { ok: false, error: 'INVALID_CREATED_AT' };
  }
  let msgId: string | null = null;
  if (typeof tgMessageId === 'number' && Number.isSafeInteger(tgMessageId) && tgMessageId > 0) msgId = String(tgMessageId);
  else if (typeof tgMessageId === 'string' && /^[1-9]\d{0,19}$/.test(tgMessageId)) msgId = tgMessageId;
  if (!msgId) return { ok: false, error: 'INVALID_TG_MESSAGE_ID' };
  return { ok: true, value: { date, createdAt, tgMessageId: msgId } };
}

export interface FeedDeliveredDeps extends LoadFeedRouteDeps {
  today?: string;
  now?: number;
  /** Firestore days backup (tests inject fakes). */
  loadLectureBackup?: typeof loadLectureBackup;
  saveLectureBackup?: typeof saveLectureBackup;
}

/**
 * POST /feed/:secret/delivered (PR-10): the box tells the server it sent the lecture version `createdAt` to Telegram.
 * 200 {ok, alreadyRecorded}; 400 invalid body; 404 unknown secret / no lecture that day; 409 another version
 * (CREATED_AT_MISMATCH) or a lecture that is not ready; 500 WRITE_FAILED (box may retry); 503 + Retry-After when the feed backup cannot be read
 * (same as the GET routes). The version must match: a regenerated lecture is a different lecture, so a stale report
 * is refused and the box does not retry a 409.
 */
export async function handleFeedDelivered(
  secret: string,
  body: unknown,
  res: FeedRouteResponse,
  deps: FeedDeliveredDeps = {}
): Promise<void> {
  const st = await loadFeedForRoute(secret, res, deps);
  if (!st) return;
  const parsed = parseFeedDeliveredBody(body, deps.today ?? kstToday());
  if (!parsed.ok) {
    res.status(400).json({ ok: false, error: parsed.error });
    return;
  }
  const { date, createdAt, tgMessageId } = parsed.value;
  let result: ReturnType<typeof markLectureDelivered>;
  try {
    result = markLectureDelivered(st.uid, date, { createdAt, tgMessageId, now: deps.now });
  } catch (err: any) {
    console.warn('[feed] could not record delivered:', String(err?.name || 'Error'));
    res.status(500).json({ ok: false, error: 'WRITE_FAILED' });
    return;
  }
  const loadBackup = deps.loadLectureBackup ?? loadLectureBackup;
  const saveBackup = deps.saveLectureBackup ?? saveLectureBackup;
  if (!result.ok && result.reason === 'NOT_FOUND') {
    // Cold start (container restarted after the morning lecture): the local state is gone, the days backup is not.
    // Record the delivery on the backup itself; a later restore copies it back into the local state.
    let backup: LectureState | null;
    try {
      backup = await loadBackup(st.secret, date);
    } catch {
      res.set('Retry-After', '30');
      res.status(503).json({ ok: false, error: 'BACKUP_UNAVAILABLE' });
      return;
    }
    if (!backup || backup.status !== 'ready') {
      res.status(404).json({ ok: false, error: 'LECTURE_NOT_FOUND' });
      return;
    }
    if (backup.createdAt !== createdAt) {
      res.status(409).json({ ok: false, error: 'CREATED_AT_MISMATCH' });
      return;
    }
    if (backup.deliveredAt) {
      const duplicateMessage = Boolean(backup.tgMessageId) && backup.tgMessageId !== tgMessageId;
      if (duplicateMessage) console.warn('[feed] delivered reported again with a different Telegram message', date);
      res.json({ ok: true, date, deliveredAt: backup.deliveredAt, alreadyRecorded: true, ...(duplicateMessage ? { duplicateMessage: true } : {}) });
      return;
    }
    const deliveredAt = new Date(deps.now ?? Date.now()).toISOString();
    try {
      await saveBackup(st.secret, { ...backup, deliveredAt, tgMessageId });
    } catch {
      // saveLectureBackup already queued a retry; the box may also retry (idempotent).
      res.set('Retry-After', '30');
      res.status(503).json({ ok: false, error: 'BACKUP_UNAVAILABLE' });
      return;
    }
    res.json({ ok: true, date, deliveredAt, alreadyRecorded: false });
    return;
  }
  if (!result.ok) {
    res.status(409).json({ ok: false, error: result.reason === 'NOT_READY' ? 'LECTURE_NOT_READY' : 'CREATED_AT_MISMATCH' });
    return;
  }
  if (!result.alreadyRecorded) {
    // Keep the delivery across a container restart. A failure queues saveLectureBackup's own retry.
    try {
      await saveBackup(st.secret, result.state);
    } catch (err: any) {
      console.warn('[feed] delivered backup deferred:', String(err?.message || 'Error'));
    }
  }
  if (result.duplicateMessage) console.warn('[feed] delivered reported again with a different Telegram message', date);
  res.json({
    ok: true,
    date,
    deliveredAt: result.state.deliveredAt,
    alreadyRecorded: result.alreadyRecorded,
    ...(result.duplicateMessage ? { duplicateMessage: true } : {}),
  });
}

export interface FeedToday {
  date: string;
  status: 'ready' | 'generating' | 'waiting' | 'nothing' | 'failed';
  title: string | null;
  itemCount: number;
  coachNote: string | null;
  audioUrl: string | null;
  audioRestoring: boolean;
  quizCount: number;
  startsAt?: string;
  error?: string;
  audioRetryAfter?: string | null;
  genBlockedUntil?: string | null;
  genSkipReason?: GenSkipReason | null;
  dailyGenCount?: number;
  dailyGenCap?: number;
  /** A force regeneration of this ready lecture is running; `audioUrl` keeps the ready lecture's audio until it is swapped. */
  regenerating?: boolean;
  /** Version of a ready lecture with audio (only then is it sent). The box sends it back with POST /feed/:secret/delivered (PR-10). */
  createdAt?: string;
}

export interface FeedDiag {
  date: string;
  status: 'ready' | 'generating' | 'waiting' | 'nothing' | 'failed';
  error: string | null;
  audioRestoring: boolean;
  hasAudio: boolean;
  generatedAt: string | null;
  durationSec: number | null;
  itemCount: number;
  newMistakeCount: number;
  reviewCount: number;
  inputNewCount: number;
  inputReviewCount: number;
  latestInputCreatedAt: string | null;
  syncedAt: string | null;
  syncNewCount: number;
  syncReviewCount: number;
  latestSyncCandidateAt: string | null;
  pendingNewCount: number;
  autoRegenerateEligible: boolean;
  audioError: LectureAudioError | null;
  audioRetryAfter: string | null;
  audioBackup: AudioBackupResult | null;
  dailyGenCount: number;
  dailyGenCap: number;
  dailyRebuildCount?: number;
  dailyCallCount?: number;
  genSkipReason: GenSkipReason | null;
  genSkipAt: string | null;
  genBlockedUntil: string | null;
  genLeaseMode: 'firestore' | 'local' | null;
}

export function feedOnReady(st: FeedSyncState) {
  return async (s: LectureState, isCurrent: () => boolean) => {
    try {
      const result = await persistLectureBackups(st.secret, s, isCurrent);
      if (isCurrent()) {
        recordLectureBackupResult(
          st.uid,
          s.date,
          { createdAt: s.createdAt, audioBackupId: s.audioBackupId },
          result
        );
      }
    } catch (err: any) {
      console.warn('[feed] lecture backup failed:', err?.name || 'error');
    }
  };
}

export function feedOnFailed(st: FeedSyncState) {
  return async (s: LectureState, isCurrent: () => boolean) => {
    try {
      await saveLectureFailureBackup(st.secret, s, isCurrent);
    } catch (err: any) {
      console.warn('[feed] lecture failure backup failed:', err?.name || 'error');
    }
  };
}

/**
 * What the previous lecture used (PR-14). A new mistake counts only when it was made after the input of the previous
 * lecture: a feed sync can be days old (the app syncs after a call), and a cold-start server has no local lecture
 * files, so "not in the previous ids" alone lets a stale sync start a lecture on a day without a call.
 */
export interface PreviousLectureInputs {
  /** Ids the previous lecture(s) already used. */
  ids: string[];
  /** Cut for length and never taught (LG-11): candidates again, but only next to a really new mistake. */
  carryIds: string[];
  /** ISO time the previous lecture's input reached (inputLatestCreatedAt, else createdAt); null = no previous lecture found. */
  inputAt: string | null;
}

/** The cut-off for a feed whose previous lecture cannot be found: the start of yesterday (KST). */
function fallbackInputCutoffMs(date: string): number {
  return Date.parse(`${shiftKstDate(date, -1)}T00:00:00+09:00`);
}

/**
 * New mistakes a lecture of `date` may teach: not used by the previous lecture, and created after its input time
 * (or, with no previous lecture, since yesterday 00:00 KST). A mistake without a valid createdAt is never new.
 * Cut-but-never-taught ids of the previous lecture (LG-11) come along only when something really new exists.
 */
export function selectNewMistakes(
  newMistakes: LectureMistakeInput[] | undefined,
  date: string,
  prev: PreviousLectureInputs
): LectureMistakeInput[] {
  const list = newMistakes || [];
  if (list.length === 0) return [];
  const inputMs = prev.inputAt ? Date.parse(prev.inputAt) : NaN;
  const cutoffMs = Number.isFinite(inputMs) ? inputMs : fallbackInputCutoffMs(date);
  const used = new Set(prev.ids);
  const isNew = (m: LectureMistakeInput): boolean => {
    if (used.has(m.id)) return false;
    const ms = typeof m.createdAt === 'string' ? Date.parse(m.createdAt) : NaN;
    return Number.isFinite(ms) && ms > cutoffMs;
  };
  if (!list.some(isNew)) return [];
  const carry = new Set(prev.carryIds);
  return list.filter((m) => isNew(m) || (carry.has(m.id) && !used.has(m.id)));
}

/** Previous-lecture inputs of the local disk only (empty on a fresh server). */
export function localPreviousLectureInputs(uid: string, date: string): PreviousLectureInputs {
  const prev = previousLectureInputLocal(uid, date);
  return { ids: prev?.ids ?? [], carryIds: prev?.carryIds ?? [], inputAt: prev?.inputAt ?? null };
}

export interface LoadPreviousInputsDeps {
  loadBackup?: (secret: string, date: string) => Promise<LectureState | null>;
  now?: number;
}

const PREVIOUS_INPUTS_TTL_MS = 60 * 60_000;
const previousInputsCache = new Map<string, { at: number; value: Promise<PreviousLectureInputs> }>();

/** Test hook: forget the cached previous-lecture inputs. */
export function clearPreviousInputsCache(): void {
  previousInputsCache.clear();
}

async function readPreviousLectureInputs(
  st: FeedSyncState,
  date: string,
  loadBackup: (secret: string, date: string) => Promise<LectureState | null>
): Promise<PreviousLectureInputs> {
  // The Firestore days backup is the source of truth: a restart or a redeploy empties the local disk.
  let found: ReturnType<typeof previousLectureInputOf> | null = null;
  for (let i = 1; i <= PREVIOUS_LECTURE_LOOKBACK_DAYS && !found; i += 1) {
    const day = shiftKstDate(date, -i);
    const backup = await loadBackup(st.secret, day); // a read error rejects: the caller does not start (fail-closed)
    const usable =
      backup &&
      backup.uid === st.uid &&
      backup.date === day &&
      (backup.status === 'ready' || (Array.isArray(backup.script) && backup.script.length > 0));
    if (usable) found = previousLectureInputOf(backup, day);
  }
  const local = previousLectureInputLocal(st.uid, date);
  const ids = new Set([...(found?.ids ?? []), ...(local?.ids ?? [])]);
  const carry = new Set([...(found?.carryIds ?? []), ...(local?.carryIds ?? [])]);
  for (const id of ids) carry.delete(id);
  // The later input time wins: a mistake is new only if it came after everything a previous lecture already saw.
  const times = [found?.inputAt, local?.inputAt].filter((t): t is string => Boolean(t)).map((t) => Date.parse(t));
  const inputAt = times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
  return { ids: [...ids], carryIds: [...carry], inputAt };
}

/**
 * The previous lecture's inputs for a start / auto-regeneration decision (PR-14), read from the Firestore days
 * backup (plus the local disk when it has them). Cached per secret and date, successes only; concurrent callers share
 * one read. Rejects when the backup cannot be read: the caller then starts nothing for that request.
 */
export function loadPreviousLectureInputs(
  st: FeedSyncState,
  date: string,
  deps: LoadPreviousInputsDeps = {}
): Promise<PreviousLectureInputs> {
  const now = deps.now ?? Date.now();
  const key = `${st.secret}:${date}`;
  const hit = previousInputsCache.get(key);
  if (hit && now - hit.at < PREVIOUS_INPUTS_TTL_MS) return hit.value;
  for (const k of previousInputsCache.keys()) {
    if (!k.endsWith(`:${date}`)) previousInputsCache.delete(k); // another day's entries are dead
  }
  const value = readPreviousLectureInputs(st, date, deps.loadBackup ?? loadLectureBackup);
  const entry = { at: now, value };
  previousInputsCache.set(key, entry);
  value.catch(() => {
    if (previousInputsCache.get(key) === entry) previousInputsCache.delete(key);
  });
  return value;
}

export function shouldAutoRegenerate(
  lecture: LectureState | null,
  st: FeedSyncState,
  now = Date.now(),
  previous?: PreviousLectureInputs
): boolean {
  if (isBeforeFeedStartKst(now)) return false;
  if (isAfterFeedDeliveryCutoffKst(now)) return false;
  if (st.autoRegenerate === false) return false;
  if (!lecture || (lecture.status !== 'ready' && lecture.status !== 'generating')) return false;
  if (lecture.deliveredAt) return false;
  const syncedMs = Date.parse(st.syncedAt || '');
  const createdMs = Date.parse(lecture.createdAt || '');
  if (!Number.isFinite(syncedMs) || !Number.isFinite(createdMs) || syncedMs <= createdMs) return false;
  const inputs = lectureInputIdSet(lecture);
  const freshNew = selectNewMistakes(
    st.newMistakes,
    lecture.date,
    previous ?? localPreviousLectureInputs(st.uid, lecture.date)
  );
  const novel = freshNew.filter((m) => !inputs.has(m.id));
  return novel.length > 0;
}

export function maybeAutoRegenerateToday(
  ai: GoogleGenAI | null,
  st: FeedSyncState,
  date: string,
  opts: {
    now?: number;
    startJob?: typeof startLectureJob;
    genRemote?: GenRemote | null;
    segStore?: LectureSegStore | null;
    /** Previous lecture's inputs (loadPreviousLectureInputs); the local disk's when omitted. */
    previousInputs?: PreviousLectureInputs;
  } = {}
): boolean {
  if (!ai) return false;
  const now = opts.now ?? Date.now();
  const lecture = readLectureState(st.uid, date, now);
  if (!lecture || lecture.status === 'generating' || lectureRebuildInFlight(st.uid, date)) return false;
  // A regeneration in its pending slot leaves the ready lecture on disk, so the status alone cannot tell.
  if (lectureRegenerating(st.uid, date)) return false;
  const previous = opts.previousInputs ?? localPreviousLectureInputs(st.uid, date);
  if (!shouldAutoRegenerate(lecture, st, now, previous)) return false;
  const freshNew = selectNewMistakes(st.newMistakes, date, previous);
  if (freshNew.length === 0) return false;
  const startJob = opts.startJob || startLectureJob;
  const genRemote = opts.genRemote !== undefined ? opts.genRemote : createFeedGenRemote(st.secret);
  startJob(ai, st.uid, date, freshNew, st.reviewMistakes, {
    force: true,
    onReady: feedOnReady(st),
    onFailed: feedOnFailed(st),
    genRemote,
    segStore: opts.segStore !== undefined ? opts.segStore : getFeedSegStore(st.secret),
  });
  return true;
}

export interface EnsureTodayLectureDeps {
  loadBackup?: (secret: string, date: string) => Promise<LectureState | null>;
  loadAudio?: typeof loadLectureAudioChunks;
  restoreLecture?: typeof restoreReadyLecture;
  synthesizeFn?: LectureSynthesizeFn;
  genRemote?: GenRemote | null;
  segStore?: LectureSegStore | null;
  now?: number;
}

const ensureInFlight = new Map<string, Promise<void>>();

/**
 * Ensure today's lecture is restored from Storage/Firestore backup if local audio is missing
 * and no generation job is actively running. Single-flight per uid:date.
 * Rejects on transient backup read failures (5xx/network) so callers do not start a duplicate job.
 */
export async function ensureTodayLecture(
  ai: GoogleGenAI | null,
  st: FeedSyncState,
  date: string,
  deps: EnsureTodayLectureDeps = {}
): Promise<void> {
  const key = `${st.uid}:${date}`;
  const inflight = ensureInFlight.get(key);
  if (inflight) return inflight;
  const work = ensureTodayLectureOnce(ai, st, date, deps).finally(() => {
    if (ensureInFlight.get(key) === work) ensureInFlight.delete(key);
  });
  ensureInFlight.set(key, work);
  return work;
}

async function ensureTodayLectureOnce(
  ai: GoogleGenAI | null,
  st: FeedSyncState,
  date: string,
  deps: EnsureTodayLectureDeps
): Promise<void> {
  const now = deps.now ?? Date.now();
  const local = readLectureState(st.uid, date, now);
  if (local?.status === 'ready' && lectureAudioPath(st.uid, date)) return;
  // readLectureState only returns 'generating' when an active job is in memory.
  if (local?.status === 'generating') return;
  if (lectureRebuildInFlight(st.uid, date) && local?.audioStatus === 'rebuilding') return;
  const epochBefore = lectureJobEpoch(st.uid, date);
  const localCreatedAtBefore = local?.createdAt;
  const genRemote = deps.genRemote !== undefined ? deps.genRemote : createFeedGenRemote(st.secret);

  const hasScript = (s: LectureState | null | undefined): s is LectureState =>
    Boolean(s?.status === 'ready' && Array.isArray(s.script) && s.script.length > 0);
  const hasPointers = (s: LectureState | null | undefined): boolean =>
    Boolean(s?.audioBackupId && typeof s.audioChunks === 'number' && s.audioChunks >= 1);
  const isOlderThan = (backupCreatedAt: string | undefined, localCreatedAt: string | undefined): boolean => {
    if (!hasScript(local) || !localCreatedAt || !backupCreatedAt) return false;
    const bMs = Date.parse(backupCreatedAt);
    const lMs = Date.parse(localCreatedAt);
    return Number.isFinite(bMs) && Number.isFinite(lMs) && bMs < lMs;
  };

  let cand: LectureState | null = null;
  if (hasScript(local) && hasPointers(local)) {
    cand = local;
  } else {
    const load = deps.loadBackup || loadLectureBackup;
    let backup: LectureState | null = null;
    try {
      backup = await load(st.secret, date);
    } catch (err) {
      if (!hasScript(local)) throw err;
    }
    const validBackup =
      backup && backup.uid === st.uid && backup.date === date && hasScript(backup) ? backup : null;
    // The script-only backup of a job that failed on this server: buildFeedToday retries it from
    // the local script as before (TIMED_OUT right away). The backup is for a new server.
    if (
      validBackup &&
      local?.status === 'failed' &&
      Array.isArray(local.script) &&
      local.script.length > 0 &&
      validBackup.createdAt === local.createdAt
    ) {
      return;
    }
    if (validBackup && hasPointers(validBackup) && !isOlderThan(validBackup.createdAt, local?.createdAt)) {
      cand = validBackup;
    } else if (hasScript(local)) {
      cand = local;
    } else if (validBackup) {
      cand = validBackup;
    } else {
      return;
    }
  }

  const cooldownUntil = retryCooldownUntilMs(cand);
  const inCooldown = cooldownUntil !== null && now < cooldownUntil;
  const hasAudioPointers = Boolean(
    cand.audioBackupId && typeof cand.audioChunks === 'number' && cand.audioChunks >= 1
  );
  const installWithoutAudio = (c: LectureState) => {
    if (c !== local || local?.audioStatus !== 'missing') {
      installBackupLectureWithoutAudio(st.uid, date, c, {
        expectedEpoch: epochBefore,
        expectedCreatedAt: localCreatedAtBefore,
        origin: c === local ? (c.audioError?.origin ?? 'local') : 'backup',
      });
    }
  };
  // Cooldown only gates TTS. A backup fetched on a cold start may still point at valid audio
  // chunks (downloading them costs no TTS quota), so try them once before honoring cooldown.
  if (inCooldown && (cand === local || !hasAudioPointers)) {
    installWithoutAudio(cand);
    return;
  }

  let pointersConfirmedMissing = false;
  if (hasAudioPointers && cand.audioBackupId && typeof cand.audioChunks === 'number') {
    const wasLocal = cand === local;
    const loadAudio = deps.loadAudio ?? loadLectureAudioChunks;
    const audioRes = await loadAudio(st.secret, date, cand.audioBackupId, cand.audioChunks).catch(
      (): LoadLectureAudioResult => ({ status: 'transient' })
    );
    if (
      audioRes.status === 'ok' &&
      installRestoredLectureAudio(st.uid, date, cand, audioRes, {
        expectedEpoch: epochBefore,
        expectedCreatedAt: localCreatedAtBefore,
      })
    ) {
      return;
    }
    if (
      lectureJobEpoch(st.uid, date) !== epochBefore ||
      readLectureState(st.uid, date, now)?.createdAt !== localCreatedAtBefore
    ) {
      return;
    }
    if (audioRes.status === 'missing') {
      pointersConfirmedMissing = true;
      cand = { ...cand };
      delete cand.audioBackupId;
      delete cand.audioChunks;
      if (wasLocal && !ai && !deps.synthesizeFn) {
        installBackupLectureWithoutAudio(st.uid, date, cand, {
          expectedEpoch: epochBefore,
          expectedCreatedAt: localCreatedAtBefore,
          origin: cand.audioError?.origin ?? 'local',
        });
        return;
      }
    }
  }

  if (inCooldown) {
    installWithoutAudio(cand);
    return;
  }

  // Restoring a ready lecture's audio reuses the saved script: it is an audio rebuild, not a new generation.
  if (peekLectureGenGate(st.uid, date, now, { ignoreCooldown: false, kind: 'rebuild' })) {
    installWithoutAudio(cand);
    return;
  }

  if (!ai && !deps.synthesizeFn) return;
  const restore = deps.restoreLecture || restoreReadyLecture;
  restore(ai as GoogleGenAI, st.uid, date, cand, {
    synthesizeFn: deps.synthesizeFn,
    onReady: feedOnReady(st),
    onFailed: feedOnFailed(st),
    now,
    genRemote,
    segStore: deps.segStore !== undefined ? deps.segStore : getFeedSegStore(st.secret),
    ...(pointersConfirmedMissing ? { clearAudioBackupPointers: true } : {}),
  });
}

/**
 * Absolute origin for public feed links (today.json audioUrl).
 * Behind Cloud Run / AI Studio the container sees HTTP, so req.protocol is http
 * unless trust proxy is on and X-Forwarded-Proto is present. Public hosts always
 * get https; localhost / loopback keep http unless the forwarded proto is https.
 */
export function publicFeedBaseUrl(input: {
  forwardedProto?: string | string[];
  forwarded?: string | string[];
  forwardedHost?: string | string[];
  host?: string | string[];
  protocol?: string;
}): string {
  const first = (v?: string | string[]) =>
    String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
  const fwdRaw = first(input.forwarded);
  const fwdProto = (fwdRaw.match(/(?:^|[;,\s])proto="?([A-Za-z]+)"?/i) || [])[1]?.toLowerCase() || '';
  const fwdHost = (fwdRaw.match(/(?:^|[;,\s])host="?([^;,"\s]+)"?/i) || [])[1] || '';
  const host = first(input.forwardedHost) || fwdHost || first(input.host);
  const xf = first(input.forwardedProto).toLowerCase();
  const declared = xf || fwdProto || String(input.protocol || '').toLowerCase();
  const isLocal = !host || /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  let proto = declared === 'http' || declared === 'https' ? declared : isLocal ? 'http' : 'https';
  if (!isLocal) proto = 'https';
  return `${proto}://${host}`;
}

function feedControlFields(
  st: FeedSyncState,
  date: string,
  now: number,
  lecture: LectureState | null,
  gen = lectureGenDiag(st.uid, date, now)
): {
  audioRetryAfter: string | null;
  genBlockedUntil: string | null;
  genSkipReason: GenSkipReason | null;
  dailyGenCount: number;
  dailyGenCap: number;
} {
  const audioRetryAfter =
    typeof lecture?.audioRetryAfter === 'string' && Number.isFinite(Date.parse(lecture.audioRetryAfter))
      ? new Date(Date.parse(lecture.audioRetryAfter)).toISOString()
      : null;
  return {
    audioRetryAfter,
    genBlockedUntil: gen.genBlockedUntil,
    genSkipReason: gen.genSkipReason,
    dailyGenCount: gen.dailyGenCount,
    dailyGenCap: gen.dailyGenCap,
  };
}

export interface BuildFeedTodayOpts {
  date?: string;
  skipStart?: boolean;
  /**
   * The previous lecture's inputs (loadPreviousLectureInputs, awaited by the route: this function is synchronous).
   * Omitted = the local disk's only, which a cold-start server does not have; the routes always pass it.
   */
  previousInputs?: PreviousLectureInputs;
  startJob?: typeof startLectureJob;
  genRemote?: GenRemote | null;
  segStore?: LectureSegStore | null;
  now?: number;
}

export function buildFeedToday(
  ai: GoogleGenAI | null,
  st: FeedSyncState,
  baseUrl: string,
  opts: BuildFeedTodayOpts = {}
): FeedToday {
  const date = opts.date || kstToday();
  const now = opts.now ?? Date.now();
  let lecture = readLectureState(st.uid, date, now);
  // Retry a failed lecture at most once per FAILED_RETRY_COOLDOWN_MS, so a feed that is
  // polled repeatedly does not restart a costly, failing generation on every request.
  const retryAfterMs = lecture?.audioRetryAfter ? Date.parse(lecture.audioRetryAfter) : NaN;
  const failedLongAgo =
    lecture?.status === 'failed' &&
    lecture.error !== 'NOTHING_TO_TEACH' &&
    (Number.isFinite(retryAfterMs)
      ? now >= retryAfterMs
      : now - Date.parse(lecture.updatedAt || lecture.createdAt) > FAILED_RETRY_COOLDOWN_MS);
  // A job cut off by a server restart did not fail on its own, so it is retried right away. A job that timed out
  // (TIMED_OUT, code JOB_TIMEOUT) did fail: it follows its retry ladder cooldown like any other failure (LG-12).
  const interrupted = lecture?.status === 'failed' && lecture.error === 'INTERRUPTED';
  const startJob = opts.startJob || startLectureJob;
  const genRemote = opts.genRemote !== undefined ? opts.genRemote : createFeedGenRemote(st.secret);
  const beforeStart = isBeforeFeedStartKst(now);

  if (!opts.skipStart && !beforeStart && (!lecture || failedLongAgo || interrupted) && ai) {
    const previous = opts.previousInputs ?? localPreviousLectureInputs(st.uid, date);
    const freshNew = selectNewMistakes(st.newMistakes, date, previous);
    // No new mistake = no call since the last lecture: review items alone never start a lecture (PR-14).
    if (freshNew.length > 0) {
      lecture = startJob(ai, st.uid, date, freshNew, st.reviewMistakes, {
        onReady: feedOnReady(st),
        onFailed: feedOnFailed(st),
        genRemote,
        segStore: opts.segStore !== undefined ? opts.segStore : getFeedSegStore(st.secret),
        now,
      });
    }
  } else if (!opts.skipStart && ai) {
    let regenState: LectureState | undefined;
    const regen = maybeAutoRegenerateToday(ai, st, date, {
      now,
      genRemote,
      previousInputs: opts.previousInputs,
      startJob: (...args) => {
        regenState = startJob(...args);
        return regenState;
      },
    });
    if (regen && regenState) {
      // A pending-slot regeneration returns its own generating state, but the feed keeps serving the ready lecture.
      lecture = (lectureRegenerating(st.uid, date) ? readLectureState(st.uid, date, now) : null) ?? regenState;
    }
  }
  const regenerating = lectureRegenerating(st.uid, date);

  const base: FeedToday = {
    date,
    status: 'nothing',
    title: null,
    itemCount: 0,
    coachNote: null,
    audioUrl: null,
    audioRestoring: false,
    quizCount: st.quizCount,
  };
  if (!lecture) {
    return beforeStart
      ? { ...base, status: 'waiting', startsAt: `${date}T05:00:00+09:00` }
      : base;
  }
  if (lecture.status === 'generating') return { ...base, status: 'generating', title: lecture.title || null };
  if (lecture.status === 'ready') {
    if (lectureAudioPath(st.uid, date)) {
      return {
        ...base,
        status: 'ready',
        createdAt: lecture.createdAt,
        title: lecture.title || null,
        itemCount: lecture.itemCount || 0,
        coachNote: lecture.coachNote || null,
        audioUrl: `${baseUrl}/feed/${st.secret}/audio/${lecture.audioFile || `${date}.mp3`}`,
        audioRestoring: false,
        ...(regenerating ? { regenerating: true } : {}),
      };
    }
    const restoring =
      lecture.audioStatus === 'rebuilding' ||
      Boolean(lectureRebuildInFlight(st.uid, date) && lecture.audioStatus !== 'missing');
    if (restoring) {
      return {
        ...base,
        status: 'ready',
        title: lecture.title || null,
        itemCount: lecture.itemCount || 0,
        coachNote: lecture.coachNote || null,
        audioUrl: null,
        audioRestoring: true,
        ...(regenerating ? { regenerating: true } : {}),
        ...feedControlFields(st, date, now, lecture),
      };
    }
    return {
      ...base,
      status: 'ready',
      title: lecture.title || null,
      itemCount: lecture.itemCount || 0,
      coachNote: lecture.coachNote || null,
      audioUrl: null,
      audioRestoring: false,
      error: lecture.error || LECTURE_AUDIO_MISSING,
      ...(regenerating ? { regenerating: true } : {}),
      ...feedControlFields(st, date, now, lecture),
    };
  }
  if (beforeStart) {
    return { ...base, status: 'waiting', startsAt: `${date}T05:00:00+09:00` };
  }
  if (lecture.error === 'NOTHING_TO_TEACH') {
    return base;
  }
  return {
    ...base,
    status: 'failed',
    error: lecture.error || 'GENERATION_FAILED',
    ...feedControlFields(st, date, now, lecture),
  };
}

/** Read-only diagnostic summary for GET /feed/:secret/today/diag.json (no secrets, ids, or text). */
export function buildFeedDiag(
  st: FeedSyncState,
  opts: { date?: string; now?: number } = {}
): FeedDiag {
  const date = opts.date || kstToday();
  const now = opts.now ?? Date.now();
  const lecture = readLectureState(st.uid, date, now);
  const hasAudio = Boolean(lecture?.status === 'ready' && lectureAudioPath(st.uid, date));
  const audioRestoring = Boolean(
    lecture?.status === 'ready' &&
      !hasAudio &&
      (lecture.audioStatus === 'rebuilding' ||
        (lectureRebuildInFlight(st.uid, date) && lecture.audioStatus !== 'missing'))
  );

  let status: FeedDiag['status'];
  if (!lecture) {
    status = isBeforeFeedStartKst(now) ? 'waiting' : 'nothing';
  } else {
    status = lecture.status;
  }

  let error: string | null = null;
  if (lecture?.status === 'failed') {
    error = lecture.error || 'GENERATION_FAILED';
  } else if (lecture?.status === 'ready' && !hasAudio && !audioRestoring) {
    error = lecture.error || LECTURE_AUDIO_MISSING;
  }

  const script = Array.isArray(lecture?.script) ? lecture!.script! : [];
  const newMistakeCount =
    script.length > 0
      ? script.filter((it) => it.kind === 'new').length
      : (lecture?.newMistakeIds?.length ?? 0);
  const reviewCount =
    script.length > 0
      ? script.filter((it) => it.kind === 'review').length
      : (lecture?.reviewMistakeIds?.length ?? 0);
  const itemCount = lecture ? (lecture.itemCount ?? (script.length || newMistakeCount + reviewCount)) : 0;

  const inputNewIds = lecture ? (lecture.inputNewIds ?? lecture.newMistakeIds ?? []) : [];
  const inputReviewIds = lecture ? (lecture.inputReviewIds ?? lecture.reviewMistakeIds ?? []) : [];
  const inputSet = lecture ? lectureInputIdSet(lecture) : new Set<string>();
  const pendingNewCount = (st.newMistakes || []).filter((m) => !inputSet.has(m.id)).length;

  const audioError = lecture?.audioError ? (sanitizeAudioError(lecture.audioError) ?? null) : null;
  const audioBackup = lecture?.audioBackup ? (sanitizeAudioBackupResult(lecture.audioBackup) ?? null) : null;
  const gen = lectureGenDiag(st.uid, date, now);
  const ctrl = feedControlFields(st, date, now, lecture, gen);

  return {
    date,
    status,
    error,
    audioRestoring,
    hasAudio,
    generatedAt: lecture?.createdAt ?? null,
    durationSec: typeof lecture?.durationSec === 'number' ? lecture.durationSec : null,
    itemCount,
    newMistakeCount,
    reviewCount,
    inputNewCount: inputNewIds.length,
    inputReviewCount: inputReviewIds.length,
    latestInputCreatedAt: lecture?.inputLatestCreatedAt ?? null,
    syncedAt: st.syncedAt || null,
    syncNewCount: st.newMistakes?.length ?? 0,
    syncReviewCount: st.reviewMistakes?.length ?? 0,
    latestSyncCandidateAt: maxCreatedAtIso([...(st.newMistakes || []), ...(st.reviewMistakes || [])]) ?? null,
    pendingNewCount,
    autoRegenerateEligible: shouldAutoRegenerate(lecture, st, now),
    audioError,
    audioRetryAfter: ctrl.audioRetryAfter,
    audioBackup,
    dailyGenCount: ctrl.dailyGenCount,
    dailyGenCap: ctrl.dailyGenCap,
    ...(gen.dailyRebuildCount ? { dailyRebuildCount: gen.dailyRebuildCount } : {}),
    ...(gen.dailyCallCount ? { dailyCallCount: gen.dailyCallCount } : {}),
    genSkipReason: ctrl.genSkipReason,
    genSkipAt: gen.genSkipAt,
    genBlockedUntil: ctrl.genBlockedUntil,
    genLeaseMode: gen.genLeaseMode,
  };
}

export function feedAudioFile(st: FeedSyncState, date: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return lectureAudioPath(st.uid, date);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function renderFeedHtml(f: FeedToday): string {
  const statusKo =
    f.status === 'ready'
      ? f.audioRestoring
        ? '오디오 복원 중'
        : '준비 완료'
      : f.status === 'generating'
      ? '생성 중'
      : f.status === 'waiting'
      ? '05:00 이후 준비'
      : f.status === 'failed'
      ? '생성 실패 — 자동 재시도 대기 중'
      : '오늘은 강의 없음';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>원콜 오늘 아침 강의</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;line-height:1.6}</style></head><body>
<h1>원콜 오늘 아침 강의</h1>
<p>날짜: ${esc(f.date)}<br>상태: <b>${statusKo}</b> (${f.status})</p>
${f.title ? `<p>제목: ${esc(f.title)}</p>` : ''}
${f.status === 'ready' ? `<p>항목 수: ${f.itemCount}</p>` : ''}
${f.coachNote ? `<p>코치 한마디: ${esc(f.coachNote)}</p>` : ''}
${f.audioUrl ? `<p>강의 재생: <a href="${esc(f.audioUrl)}">${esc(f.audioUrl)}</a></p><audio controls preload="none" src="${esc(f.audioUrl)}"></audio>` : ''}
<p>오늘 퀴즈: ${f.quizCount}개</p>
</body></html>`;
}
