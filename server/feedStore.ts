/**
 * Firestore backup of the Grok Bot feed sync.
 *
 * Cloud Run wipes .data/ whenever it starts a fresh server (after a quiet night, or a
 * Publish), so the feed URL used to 404 until the user opened the app again. On every
 * /api/feed/sync the server now also writes feeds/{id} with the user's own ID token,
 * and a fresh server reads it back with no login when the feed URL is opened.
 *
 * The document is readable by anyone who knows its id (rules: get only, no list), so
 * everything in it except uid is AES-256-GCM encrypted with a key derived from the feed
 * secret; the id is a different hash of the secret. Without the secret the document
 * reveals nothing, and whoever holds the secret could already use the feed.
 * The user's Gemini key from Settings rides along inside the ciphertext (user's choice,
 * 2026-10-19), so a fresh server can make the morning lecture before anyone signs in.
 * Whoever holds the feed secret can therefore recover that key.
 *
 * FEED_BACKUP_PEPPER (server-only env, optional): when set, the key also mixes in the pepper, so the
 * feed secret alone no longer opens the ciphertext (CL-12). Reads try the pepper key first and then the
 * legacy key once, so ciphertext written before the pepper existed still opens (no downtime); new writes
 * always use the pepper key, and the next /api/feed/sync re-encrypts the feed document. Unset = unchanged.
 */
import crypto from 'crypto';
import fs from 'fs';
import { firestoreCommitUrl, firestoreDocName, firestoreDocUrl } from './userKey.ts';
import type { FeedSyncState } from './feed.ts';
import { lectureAudioPath, readLectureState, replaceLectureAudioWithMp3, type LectureState } from './lecture.ts';
import { transcodeWavToMp3 } from './lectureAudioEncode.ts';
import {
  AUDIO_BACKUP_COMMIT_TIMEOUT_MS,
  AUDIO_CHUNK_MAX,
  buildAudioChunkWrites,
  prepareLectureAudioChunks,
} from './lectureAudioBackup.ts';
import {
  sanitizeAudioBackupResult,
  sanitizeAudioError,
  type AudioBackupResult,
} from './lectureAudioError.ts';
import {
  applyGenRelease,
  applyGenRenew,
  decideGenAcquire,
  sanitizeGenControl,
  type GenAcquireReq,
  type GenControl,
  type GenReleaseReq,
  type GenRemote,
  type GenRenewReq,
  type GenSkip,
} from './lectureGenGuard.ts';

export interface FeedBackup {
  state: FeedSyncState;
  /** Gemini key the user saved in Settings, only when that is the key the server uses. */
  apiKey?: string;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();
const genControlCache = new Map<string, GenControl>();

export function feedDocId(secret: string): string {
  return sha256(`aicall-feed-id:${secret}`).toString('hex');
}

function gcCacheKey(secret: string, date: string): string {
  return `${feedDocId(secret)}:${date}`;
}

function feedBackupPepper(): string {
  return (process.env.FEED_BACKUP_PEPPER || '').trim();
}

/** Key derived from the feed secret alone: what every backup written before FEED_BACKUP_PEPPER used. */
export function legacyFeedCipherKey(secret: string): Buffer {
  return sha256(`aicall-feed-key:${secret}`);
}

/** Key for new writes: pepper-mixed when FEED_BACKUP_PEPPER is set, otherwise the legacy key. */
export function feedCipherKey(secret: string): Buffer {
  const pepper = feedBackupPepper();
  return pepper ? sha256(`aicall-feed-key:${secret}:${pepper}`) : legacyFeedCipherKey(secret);
}

/** Keys to try when reading, in order: the current key, then (only with a pepper set) the legacy key. */
export function feedCipherKeys(secret: string): Buffer[] {
  const keys = [feedCipherKey(secret)];
  if (feedBackupPepper()) keys.push(legacyFeedCipherKey(secret));
  return keys;
}

function encryptJson<T>(secret: string, payload: T): { iv: string; data: string } {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', feedCipherKey(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(payload), 'utf8'), c.final(), c.getAuthTag()]);
  return { iv: iv.toString('base64'), data: body.toString('base64') };
}

function decryptJson<T>(secret: string, iv: string, data: string): T {
  const raw = Buffer.from(data, 'base64');
  let lastErr: unknown = new Error('decrypt failed');
  for (const key of feedCipherKeys(secret)) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      d.setAuthTag(raw.subarray(raw.length - 16));
      const json = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8');
      return JSON.parse(json) as T;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export function encryptFeed(secret: string, backup: FeedBackup): { iv: string; data: string } {
  return encryptJson(secret, backup);
}

export function decryptFeed(secret: string, iv: string, data: string): FeedBackup {
  return decryptJson<FeedBackup>(secret, iv, data);
}

export function encryptLectureBackup(secret: string, state: LectureState): { iv: string; data: string } {
  return encryptJson(secret, state);
}

export function decryptLectureBackup(secret: string, iv: string, data: string): LectureState {
  return decryptJson<LectureState>(secret, iv, data);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validIsoOrUndef(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 40) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function sanitizeReadyLectureForBackup(
  state: LectureState,
  opts: { originOverride?: 'local' | 'backup' } = {}
): LectureState | null {
  if (!state || state.status !== 'ready') return null;
  if (typeof state.uid !== 'string' || !state.uid) return null;
  if (typeof state.date !== 'string' || !DATE_RE.test(state.date)) return null;
  if (!Array.isArray(state.script) || state.script.length === 0) return null;
  const audioChunks =
    typeof state.audioChunks === 'number' &&
    Number.isInteger(state.audioChunks) &&
    state.audioChunks >= 1 &&
    state.audioChunks <= AUDIO_CHUNK_MAX
      ? state.audioChunks
      : undefined;
  const audioRebuildFailedAt = validIsoOrUndef(state.audioRebuildFailedAt);
  const audioRetryAfter = validIsoOrUndef(state.audioRetryAfter);
  const rawAudioError = sanitizeAudioError(state.audioError);
  const audioError = rawAudioError
    ? opts.originOverride
      ? { ...rawAudioError, origin: opts.originOverride }
      : rawAudioError
    : undefined;
  const audioBackup = sanitizeAudioBackupResult(state.audioBackup);
  return {
    uid: state.uid,
    date: state.date,
    status: 'ready',
    ...(typeof state.title === 'string' ? { title: state.title } : {}),
    script: state.script,
    ...(typeof state.coachNote === 'string' ? { coachNote: state.coachNote } : {}),
    ...(typeof state.itemCount === 'number' ? { itemCount: state.itemCount } : {}),
    newMistakeIds: Array.isArray(state.newMistakeIds) ? state.newMistakeIds : [],
    reviewMistakeIds: Array.isArray(state.reviewMistakeIds) ? state.reviewMistakeIds : [],
    ...(Array.isArray(state.inputNewIds) ? { inputNewIds: state.inputNewIds } : {}),
    ...(Array.isArray(state.inputReviewIds) ? { inputReviewIds: state.inputReviewIds } : {}),
    ...(Array.isArray(state.droppedIds) && state.droppedIds.length > 0 ? { droppedIds: state.droppedIds } : {}),
    ...(typeof state.inputLatestCreatedAt === 'string'
      ? { inputLatestCreatedAt: state.inputLatestCreatedAt }
      : {}),
    ttsEngine: state.ttsEngine === 'elevenlabs' ? 'elevenlabs' : 'gemini',
    ...(typeof state.chars === 'number' ? { chars: state.chars } : {}),
    ...(typeof state.textTokens === 'number' ? { textTokens: state.textTokens } : {}),
    ...(typeof state.textInputTokens === 'number' ? { textInputTokens: state.textInputTokens } : {}),
    ...(typeof state.textOutputTokens === 'number' ? { textOutputTokens: state.textOutputTokens } : {}),
    ...(typeof state.ttsAudioSec === 'number' ? { ttsAudioSec: state.ttsAudioSec } : {}),
    ...(typeof state.ttsAudioChars === 'number' ? { ttsAudioChars: state.ttsAudioChars } : {}),
    ...(typeof state.durationSec === 'number' ? { durationSec: state.durationSec } : {}),
    ...(typeof state.audioBackupId === 'string' && state.audioBackupId
      ? { audioBackupId: state.audioBackupId }
      : {}),
    ...(audioChunks !== undefined ? { audioChunks } : {}),
    ...(audioRebuildFailedAt ? { audioRebuildFailedAt } : {}),
    ...(audioRetryAfter ? { audioRetryAfter } : {}),
    ...(audioError ? { audioError } : {}),
    ...(audioBackup ? { audioBackup } : {}),
    ...(state.durationFit && typeof state.durationFit === 'object'
      ? { durationFit: state.durationFit }
      : {}),
    // PR-10: the Telegram delivery of this version survives a container restart (restore copies the backup).
    ...(validIsoOrUndef(state.deliveredAt) ? { deliveredAt: validIsoOrUndef(state.deliveredAt) } : {}),
    ...(typeof state.tgMessageId === 'string' && /^[1-9]\d{0,19}$/.test(state.tgMessageId)
      ? { tgMessageId: state.tgMessageId }
      : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt || new Date().toISOString(),
  };
}

/**
 * Commit encrypted audio chunks + days backup atomically via Firestore `documents:commit`.
 * Falls back to pointer-free days PATCH on commit failure or when audio exceeds 8 chunks.
 */
export async function persistLectureBackups(
  secret: string,
  state: LectureState,
  isCurrent: () => boolean = () => true
): Promise<AudioBackupResult> {
  const nowIso = new Date().toISOString();
  const notCurrentResult = (): AudioBackupResult => ({
    target: 'firestore',
    result: 'not_current',
    httpStatus: null,
    chunks: null,
    bytes: null,
    at: nowIso,
  });
  if (!secret || !isCurrent()) return notCurrentResult();

  let workState = state;

  const saveWithoutPointers = async (result: AudioBackupResult): Promise<AudioBackupResult> => {
    if (!isCurrent()) return { ...result, result: 'not_current', httpStatus: null };
    const noPointers: LectureState = {
      ...workState,
      audioBackupId: undefined,
      audioChunks: undefined,
      audioBackup: result,
    };
    try {
      await saveLectureBackup(secret, noPointers);
    } catch (err: any) {
      console.warn('[lecture] fallback days backup failed:', err?.name || 'error');
    }
    return result;
  };

  let audioPath = lectureAudioPath(state.uid, state.date);
  if (!audioPath || !state.audioBackupId) {
    return saveWithoutPointers({
      target: 'firestore',
      result: 'no_file',
      httpStatus: null,
      chunks: null,
      bytes: null,
      at: nowIso,
    });
  }

  if (audioPath.toLowerCase().endsWith('.wav')) {
    try {
      const wavBuf = fs.readFileSync(audioPath);
      const mp3 = await transcodeWavToMp3(wavBuf);
      if (!isCurrent()) return notCurrentResult();
      const replaced = replaceLectureAudioWithMp3(workState.uid, workState.date, mp3.buffer, {
        createdAt: workState.createdAt,
        audioBackupId: workState.audioBackupId,
      });
      if (!replaced) return notCurrentResult();
      audioPath = replaced.audioPath;
      workState = {
        ...workState,
        audioFile: replaced.audioFile,
        audioMime: replaced.audioMime,
        updatedAt: replaced.updatedAt,
      };
    } catch (err: any) {
      console.warn('[lecture] wav transcode before backup failed:', err?.name || 'error');
    }
  }

  const prep = prepareLectureAudioChunks(secret, workState, audioPath);
  if (!prep.ok) {
    if (prep.tooLarge) {
      return saveWithoutPointers({
        target: 'firestore',
        result: 'too_large',
        httpStatus: null,
        chunks: prep.chunks,
        bytes: prep.bytes,
        at: nowIso,
      });
    }
    return saveWithoutPointers({
      target: 'firestore',
      result: 'no_file',
      httpStatus: null,
      chunks: null,
      bytes: null,
      at: nowIso,
    });
  }

  const commitUrl = firestoreCommitUrl();
  const daysDocName = firestoreDocName(`feeds/${feedDocId(secret)}/days/${state.date}`);
  const chunkWrites = buildAudioChunkWrites(
    secret,
    state.date,
    prep.chunks,
    workState.updatedAt || nowIso
  );
  if (!commitUrl || !daysDocName || !chunkWrites) {
    return saveWithoutPointers({
      target: 'firestore',
      result: 'http_error',
      httpStatus: null,
      chunks: prep.chunks.length,
      bytes: prep.bytes,
      at: nowIso,
    });
  }

  const okResult: AudioBackupResult = {
    target: 'firestore',
    result: 'ok',
    httpStatus: 200,
    chunks: prep.chunks.length,
    bytes: prep.bytes,
    at: nowIso,
  };
  const nextState: LectureState = {
    ...workState,
    audioChunks: prep.chunks.length,
    audioBackup: okResult,
  };
  const clean = sanitizeReadyLectureForBackup(nextState);
  if (!clean) {
    return {
      target: 'firestore',
      result: 'http_error',
      httpStatus: null,
      chunks: prep.chunks.length,
      bytes: prep.bytes,
      at: nowIso,
    };
  }
  // The days doc also holds genControl (daily cap, lease, cooldown). Read it fresh and commit with an updateTime
  // precondition, so a backup can never write back an old copy of it. No read, or a lost race that keeps
  // happening: nothing is written here, and the pointer-free fallback below (also CAS) defers instead of overwriting.
  let failResult: AudioBackupResult = {
    target: 'firestore',
    result: 'http_error',
    httpStatus: 409,
    chunks: prep.chunks.length,
    bytes: prep.bytes,
    at: nowIso,
  };
  for (let attempt = 0; attempt < GEN_CAS_MAX_ATTEMPTS; attempt++) {
    const read = await readDaysDoc(secret, clean.date);
    if (!read.ok) {
      failResult = {
        target: 'firestore',
        result: 'network',
        httpStatus: null,
        chunks: prep.chunks.length,
        bytes: prep.bytes,
        at: nowIso,
      };
      break;
    }
    const gc = sanitizeGenControl(read.raw.genControl);
    genControlCache.set(gcCacheKey(secret, clean.date), gc);
    const body = keepDeliveredFrom({ ...(clean as unknown as Record<string, unknown>) }, read.raw, clean.createdAt);
    const { iv, data } = encryptJson(secret, { ...body, genControl: gc });
    if (!isCurrent()) return notCurrentResult();
    try {
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [
            ...chunkWrites,
            {
              update: {
                name: daysDocName,
                fields: {
                  iv: { stringValue: iv },
                  data: { stringValue: data },
                  updatedAt: { stringValue: clean.updatedAt },
                },
              },
              currentDocument: read.updateTime ? { updateTime: read.updateTime } : { exists: read.exists },
            },
          ],
        }),
        signal: AbortSignal.timeout(AUDIO_BACKUP_COMMIT_TIMEOUT_MS),
      });
      if (res.ok) {
        // The days doc now holds this lecture with its audio pointers: an older retry still waiting (a failed
        // script backup or a pointer-less fallback) must not run later and write the pointers away.
        clearLectureBackupRetry(secret, workState.date);
        return isCurrent() ? okResult : { ...okResult, result: 'not_current', httpStatus: null };
      }
      console.warn('[lecture] audio backup commit failed', res.status);
      failResult = {
        target: 'firestore',
        result: res.status === 401 || res.status === 403 ? 'denied' : 'http_error',
        httpStatus: res.status,
        chunks: prep.chunks.length,
        bytes: prep.bytes,
        at: nowIso,
      };
      if (await isCasConflict(res)) continue;
      break;
    } catch (err: any) {
      console.warn('[lecture] audio backup commit failed', err?.name || 'error');
      const kind =
        err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network';
      failResult = {
        target: 'firestore',
        result: kind,
        httpStatus: null,
        chunks: prep.chunks.length,
        bytes: prep.bytes,
        at: nowIso,
      };
      break;
    }
  }

  return saveWithoutPointers(failResult);
}

/**
 * Save failure diagnostics (audioRebuildFailedAt, audioRetryAfter, sanitized audioError)
 * while preserving any existing audioBackupId/audioChunks pointers on state.
 */
export async function saveLectureFailureBackup(
  secret: string,
  state: LectureState,
  isCurrent: () => boolean = () => true
): Promise<void> {
  if (!secret || !isCurrent()) return;
  if (state?.status === 'failed') {
    // A job that failed after the script was written (e.g. TIMED_OUT during TTS) keeps
    // its script only on this container's disk. Back it up as a ready lecture with no
    // audio, so a redeployed container rebuilds just the audio instead of finding
    // nothing and starting a new generation (11/27). Never replace an existing ready backup.
    const scriptOnly = failedJobScriptBackup(state);
    if (!scriptOnly) return;
    let existing: LectureState | null;
    try {
      existing = await loadLectureBackup(secret, scriptOnly.date);
    } catch {
      return;
    }
    if (existing || !isCurrent()) return;
    await saveLectureBackup(secret, scriptOnly);
    return;
  }
  await saveLectureBackup(secret, state);
}

/** Ready-without-audio copy of a failed job that already has a script; null when there is no script. */
export function failedJobScriptBackup(state: LectureState): LectureState | null {
  if (!state || state.status !== 'failed') return null;
  if (!Array.isArray(state.script) || state.script.length === 0) return null;
  const next: LectureState = { ...state, status: 'ready', audioStatus: 'missing' };
  delete next.audioFile;
  delete next.audioMime;
  delete next.audioBackupId;
  delete next.audioChunks;
  delete next.audioBackup;
  delete next.audioProgress;
  // The feed retries INTERRUPTED right away on the same server (a restart is not a failure); keep that on a new one.
  // TIMED_OUT keeps its cooldown (LG-12).
  if (state.error === 'INTERRUPTED') delete next.audioRetryAfter;
  return next;
}

const GEN_CAS_TIMEOUT_MS = 5000;
const GEN_CAS_MAX_ATTEMPTS = 3;

/** A backup that could not be written (store unreachable, or the days doc kept changing) is retried later. */
export const LECTURE_BACKUP_RETRY_DELAYS_MS = [15_000, 60_000, 180_000];
const backupRetries = new Map<string, { timer: ReturnType<typeof setTimeout>; state: LectureState }>();

export function cancelLectureBackupRetries(): void {
  for (const r of backupRetries.values()) clearTimeout(r.timer);
  backupRetries.clear();
}

export function pendingLectureBackupRetries(): number {
  return backupRetries.size;
}

/** Drops a waiting retry for this day (a newer write already landed). */
export function clearLectureBackupRetry(secret: string, date: string): void {
  const key = gcCacheKey(secret, date);
  const prev = backupRetries.get(key);
  if (prev) {
    clearTimeout(prev.timer);
    backupRetries.delete(key);
  }
}

function scheduleLectureBackupRetry(secret: string, clean: LectureState, attempt = 0): void {
  const key = gcCacheKey(secret, clean.date);
  const prev = backupRetries.get(key);
  if (prev) clearTimeout(prev.timer);
  if (attempt >= LECTURE_BACKUP_RETRY_DELAYS_MS.length) {
    backupRetries.delete(key);
    console.warn('[lecture] days backup retries exhausted');
    return;
  }
  const timer = setTimeout(() => {
    void runLectureBackupRetry(secret, clean, attempt);
  }, LECTURE_BACKUP_RETRY_DELAYS_MS[attempt]);
  timer.unref?.();
  backupRetries.set(key, { timer, state: clean });
}

async function runLectureBackupRetry(secret: string, clean: LectureState, attempt: number): Promise<void> {
  const key = gcCacheKey(secret, clean.date);
  if (backupRetries.get(key)?.state !== clean) return; // replaced by a newer backup, or cancelled
  backupRetries.delete(key);
  // The lecture was regenerated since: this copy is stale, the new one has its own backup.
  const local = readLectureState(clean.uid, clean.date);
  if (local && local.createdAt !== clean.createdAt) return;
  let outcome: Awaited<ReturnType<typeof writeLectureBackupCas>>;
  try {
    outcome = await writeLectureBackupCas(secret, clean, true);
  } catch {
    outcome = 'unavailable';
  }
  if (outcome !== 'ok') scheduleLectureBackupRetry(secret, clean, attempt + 1);
}

/**
 * Replaces the lecture part of the days doc inside casDaysDoc: the raw lecture fields change, genControl is
 * carried over from the doc just read, and the PATCH carries its updateTime. Never a blind overwrite.
 * `skipIfNewer` (retries only) leaves a doc whose lecture is newer than ours alone.
 */
/**
 * PR-10: a Telegram delivery recorded on the days doc belongs to that version (`createdAt`). Writers of the same
 * version that do not carry it (audio backup commit, late retry) copy it over instead of dropping it.
 */
function keepDeliveredFrom(
  out: Record<string, unknown>,
  raw: Record<string, unknown>,
  createdAt: string | undefined
): Record<string, unknown> {
  if (!out.deliveredAt && typeof raw.deliveredAt === 'string' && raw.createdAt === createdAt) {
    out.deliveredAt = raw.deliveredAt;
    if (typeof raw.tgMessageId === 'string' && !out.tgMessageId) out.tgMessageId = raw.tgMessageId;
  }
  return out;
}

async function writeLectureBackupCas(
  secret: string,
  clean: LectureState,
  skipIfNewer = false
): Promise<'ok' | 'unavailable' | 'conflict'> {
  const cas = await casDaysDoc<boolean>(secret, clean.date, (raw, gc) => {
    if (skipIfNewer) {
      const existingMs = Date.parse(typeof raw.createdAt === 'string' ? raw.createdAt : '');
      const ourMs = Date.parse(clean.createdAt || '');
      if (Number.isFinite(existingMs) && Number.isFinite(ourMs) && existingMs > ourMs) {
        return { write: false, result: false };
      }
      // Same lecture, but the doc already carries audio pointers (an audio backup landed after this retry was
      // queued) or a later update: a late retry must not replace it with an older, pointer-less copy.
      if (Number.isFinite(existingMs) && Number.isFinite(ourMs) && existingMs === ourMs) {
        const existingHasPointers =
          (typeof raw.audioBackupId === 'string' && raw.audioBackupId !== '') ||
          (typeof raw.audioChunks === 'number' && raw.audioChunks > 0);
        const oursHasPointers = Boolean(clean.audioBackupId) || (typeof clean.audioChunks === 'number' && clean.audioChunks > 0);
        const existingUpd = Date.parse(typeof raw.updatedAt === 'string' ? raw.updatedAt : '');
        const ourUpd = Date.parse(clean.updatedAt || '');
        if (
          (existingHasPointers && !oursHasPointers) ||
          (Number.isFinite(existingUpd) && Number.isFinite(ourUpd) && existingUpd > ourUpd)
        ) {
          // PR-10: the doc is newer, but a delivery this retry carries must still land: keep the doc, add only that.
          if (clean.deliveredAt && !raw.deliveredAt) {
            const merged: Record<string, unknown> = { ...raw, deliveredAt: clean.deliveredAt };
            if (clean.tgMessageId) merged.tgMessageId = clean.tgMessageId;
            delete merged.genControl;
            return { write: true, next: gc, raw: merged, result: true };
          }
          return { write: false, result: false };
        }
      }
    }
    // PR-10: any writer of the same version (late retry, audio backup result) keeps a delivery already recorded.
    const out = keepDeliveredFrom({ ...(clean as unknown as Record<string, unknown>) }, raw, clean.createdAt);
    return { write: true, next: gc, raw: out, result: true };
  });
  if (cas.ok === 'unavailable') return 'unavailable';
  if (!cas.ok) return 'conflict';
  return 'ok';
}

/**
 * Write (or replace) a ready lecture script/state backup without user login.
 * Firestore rules gate writes on a valid parent feed doc and strictly typed {iv, data, updatedAt}.
 * The doc is shared with the generation gate (genControl): this write is a CAS that keeps genControl, and when
 * the store is unreachable or the doc keeps changing it writes nothing, schedules a later retry and throws.
 */
export async function saveLectureBackup(secret: string, state: LectureState): Promise<void> {
  if (!secret) return;
  const clean = sanitizeReadyLectureForBackup(state);
  if (!clean) return;
  if (!firestoreDocUrl(`feeds/${feedDocId(secret)}/days/${clean.date}`)) return;
  const outcome = await writeLectureBackupCas(secret, clean);
  if (outcome === 'ok') {
    clearLectureBackupRetry(secret, clean.date);
    return;
  }
  scheduleLectureBackupRetry(secret, clean);
  throw new Error(outcome === 'conflict' ? 'Firestore days backup conflict' : 'Firestore days backup unavailable');
}

type CasMutateResult<T> =
  | { write: false; result: T }
  /** `raw` replaces the lecture fields of the doc; genControl is always written from `next`. */
  | { write: true; next: GenControl; raw?: Record<string, unknown>; result: T };

async function isCasConflict(res: Response): Promise<boolean> {
  if (res.status === 409 || res.status === 412) return true;
  if (res.status !== 400) return false;
  try {
    const text = typeof (res as any).text === 'function' ? await (res as any).text() : '';
    if (!text) return true;
    return /FAILED_PRECONDITION|ALREADY_EXISTS|ABORTED/i.test(text);
  } catch {
    return true;
  }
}

type DaysDocRead =
  | { ok: true; exists: boolean; updateTime?: string; raw: Record<string, unknown> }
  | { ok: false };

/**
 * One consistent read of the days doc: decrypted fields plus the updateTime a later write can be conditioned on.
 * `ok: false` = the store could not be read (network, non-404 error, undecodable doc); a missing doc is `exists: false`.
 */
async function readDaysDoc(secret: string, date: string): Promise<DaysDocRead> {
  if (!secret || !DATE_RE.test(date)) return { ok: false };
  const baseUrl = firestoreDocUrl(`feeds/${feedDocId(secret)}/days/${date}`);
  if (!baseUrl) return { ok: false };
  let getRes: Response;
  try {
    getRes = await fetch(baseUrl, { signal: AbortSignal.timeout(GEN_CAS_TIMEOUT_MS) });
  } catch {
    return { ok: false };
  }
  if (getRes.status === 404) return { ok: true, exists: false, raw: { date } };
  if (!getRes.ok) return { ok: false };
  let json: any;
  try {
    json = await getRes.json();
  } catch {
    return { ok: false };
  }
  const updateTime = typeof json?.updateTime === 'string' && json.updateTime ? json.updateTime : undefined;
  const iv = String(json?.fields?.iv?.stringValue || '');
  const data = String(json?.fields?.data?.stringValue || '');
  if (!iv || !data) return { ok: false };
  let dec: unknown;
  try {
    dec = decryptJson<Record<string, unknown>>(secret, iv, data);
  } catch {
    return { ok: false };
  }
  if (!dec || typeof dec !== 'object') return { ok: false };
  const decObj = dec as Record<string, unknown>;
  return { ok: true, exists: true, ...(updateTime ? { updateTime } : {}), raw: decObj.date === date ? decObj : { date } };
}

async function casDaysDoc<T>(
  secret: string,
  date: string,
  mutate: (raw: Record<string, unknown>, gc: GenControl) => CasMutateResult<T>
): Promise<{ ok: true; gc: GenControl; result: T } | { ok: 'unavailable' } | { ok: false; conflict: true }> {
  if (!secret || !DATE_RE.test(date)) return { ok: 'unavailable' };
  const baseUrl = firestoreDocUrl(`feeds/${feedDocId(secret)}/days/${date}`);
  if (!baseUrl) return { ok: 'unavailable' };

  for (let attempt = 0; attempt < GEN_CAS_MAX_ATTEMPTS; attempt++) {
    const read = await readDaysDoc(secret, date);
    if (!read.ok) return { ok: 'unavailable' };
    const { exists, updateTime, raw } = read;

    const gc = sanitizeGenControl(raw.genControl);
    const mut = mutate(raw, gc);
    if (!mut.write) {
      genControlCache.set(gcCacheKey(secret, date), gc);
      return { ok: true, gc, result: mut.result };
    }

    const nextPayload = { ...(mut.raw ?? raw), genControl: mut.next };
    const { iv, data } = encryptJson(secret, nextPayload);
    const nowIso = new Date().toISOString();
    const precond = updateTime
      ? `currentDocument.updateTime=${encodeURIComponent(updateTime)}`
      : exists
      ? 'currentDocument.exists=true'
      : 'currentDocument.exists=false';

    let patchRes: Response;
    try {
      patchRes = await fetch(`${baseUrl}?${precond}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            iv: { stringValue: iv },
            data: { stringValue: data },
            updatedAt: { stringValue: nowIso },
          },
        }),
        signal: AbortSignal.timeout(GEN_CAS_TIMEOUT_MS),
      });
    } catch {
      return { ok: 'unavailable' };
    }

    if (patchRes.ok) {
      genControlCache.set(gcCacheKey(secret, date), mut.next);
      return { ok: true, gc: mut.next, result: mut.result };
    }
    if (await isCasConflict(patchRes)) {
      continue;
    }
    return { ok: 'unavailable' };
  }

  return { ok: false, conflict: true };
}

export async function acquireLectureGenLease(
  secret: string,
  date: string,
  req: GenAcquireReq
): Promise<
  | { ok: true; gc: GenControl }
  | { ok: false; skip: GenSkip; gc: GenControl }
  | { ok: 'unavailable' }
> {
  const cas = await casDaysDoc<
    { ok: true; gc: GenControl } | { ok: false; skip: GenSkip; gc: GenControl }
  >(secret, date, (_raw, gc) => {
    const d = decideGenAcquire(gc, req);
    if (!d.ok) {
      return { write: false, result: { ok: false, skip: d.skip, gc } };
    }
    return { write: true, next: d.next, result: { ok: true, gc: d.next } };
  });
  if (cas.ok === 'unavailable') return { ok: 'unavailable' };
  if (!cas.ok) {
    return {
      ok: false,
      skip: {
        reason: 'lease',
        at: new Date(req.now).toISOString(),
        until: new Date(req.now + 30_000).toISOString(),
      },
      gc: genControlCache.get(gcCacheKey(secret, date)) ?? { genCount: 0 },
    };
  }
  return cas.result;
}

export async function releaseLectureGenLease(
  secret: string,
  date: string,
  rel: GenReleaseReq
): Promise<void> {
  const cas = await casDaysDoc<void>(secret, date, (_raw, gc) => ({
    write: true,
    next: applyGenRelease(gc, rel),
    result: undefined,
  }));
  if (cas.ok !== true) {
    console.warn('[feedStore] releaseLectureGenLease skipped:', cas.ok === 'unavailable' ? 'unavailable' : 'conflict');
  }
}

export async function renewLectureGenLeaseWithCount(
  secret: string,
  date: string,
  req: GenRenewReq
): Promise<{ status: 'ok' | 'lost' | 'unavailable'; callCount?: number }> {
  const cas = await casDaysDoc<{ ok: boolean; callCount?: number }>(secret, date, (_raw, gc) => {
    const r = applyGenRenew(gc, req);
    if (!r.ok) return { write: false, result: { ok: false } };
    // callCount rides back so the slot can stop a job that went over the day's call budget (LG-14).
    const callCount = r.next.callCount;
    return r.write
      ? { write: true, next: r.next, result: { ok: true, callCount } }
      : { write: false, result: { ok: true, callCount } };
  });
  if (cas.ok === 'unavailable') return { status: 'unavailable' };
  if (!cas.ok) return { status: 'unavailable' }; // CAS conflict after retries: do not fence on a guess
  return cas.result.ok ? { status: 'ok', callCount: cas.result.callCount } : { status: 'lost' };
}

export async function renewLectureGenLease(
  secret: string,
  date: string,
  req: GenRenewReq
): Promise<'ok' | 'lost' | 'unavailable'> {
  return (await renewLectureGenLeaseWithCount(secret, date, req)).status;
}

export function createFeedGenRemote(secret: string): GenRemote | null {
  if (!secret || process.env.LECTURE_GEN_LEASE === 'off') return null;
  if (!firestoreDocUrl(`feeds/${feedDocId(secret)}/days/2000-01-01`)) return null;
  return {
    acquire: (date, req) => acquireLectureGenLease(secret, date, req),
    release: (date, rel) => releaseLectureGenLease(secret, date, rel),
    renew: (date, req) => renewLectureGenLeaseWithCount(secret, date, req),
  };
}

export const FEED_FETCH_TIMEOUT_MS = 5000;

/** Read and verify a ready lecture backup for the requested date without login. */
export async function loadLectureBackup(secret: string, date: string): Promise<LectureState | null> {
  if (!secret || !DATE_RE.test(date)) return null;
  const url = firestoreDocUrl(`feeds/${feedDocId(secret)}/days/${date}`);
  if (!url) return null;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS) });
  } catch (err: any) {
    throw new Error(err?.name ? `Firestore fetch ${err.name}` : 'Firestore fetch failed');
  }
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
  const json: any = await res.json();
  const iv = String(json?.fields?.iv?.stringValue || '');
  const data = String(json?.fields?.data?.stringValue || '');
  if (!iv || !data) return null;
  let backup: LectureState;
  try {
    backup = decryptLectureBackup(secret, iv, data);
  } catch {
    return null;
  }
  if (!backup || typeof backup !== 'object') return null;
  if (backup.date !== date) return null;
  return sanitizeReadyLectureForBackup(backup, { originOverride: 'backup' });
}

/** Write (or replace) the backup as the signed-in user. */
export async function saveFeedBackup(idToken: string, backup: FeedBackup): Promise<void> {
  const url = firestoreDocUrl(`feeds/${feedDocId(backup.state.secret)}`);
  if (!url) return;
  const { iv, data } = encryptFeed(backup.state.secret, backup);
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        uid: { stringValue: backup.state.uid },
        iv: { stringValue: iv },
        data: { stringValue: data },
        updatedAt: { stringValue: backup.state.syncedAt },
      },
    }),
    signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
}

/** Remove the backup of a secret that was replaced in Settings, so the old URL stops working. */
export async function deleteFeedBackup(idToken: string, secret: string): Promise<void> {
  const url = firestoreDocUrl(`feeds/${feedDocId(secret)}`);
  if (!url) return;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS),
  });
  if (!res.ok && res.status !== 404) throw new Error(`Firestore ${res.status}`);
}

export interface BackupRetireResult {
  /** The new secret's backup document was written. */
  backedUp: boolean;
  /**
   * The previous secret's backup is gone (deleted, or already absent), or there was nothing to retire.
   * Only this lets the client move users/{uid}.feedSecret to the new secret (DL-04, X-13).
   */
  deletedPrevious: boolean;
}

/**
 * Two-step secret rotation on the server: write the new secret's backup first, and only then delete the old
 * one, so a failure never leaves the user with no backup. Never throws; failures only show in the result.
 */
export async function backupAndRetirePrevious(
  idToken: string,
  backup: FeedBackup,
  previousSecret: string | undefined,
  deps: {
    save?: (idToken: string, backup: FeedBackup) => Promise<void>;
    remove?: (idToken: string, secret: string) => Promise<void>;
  } = {}
): Promise<BackupRetireResult> {
  const hasPrevious = !!previousSecret && previousSecret !== backup.state.secret;
  const result: BackupRetireResult = { backedUp: false, deletedPrevious: !hasPrevious };
  try {
    await (deps.save || saveFeedBackup)(idToken, backup);
    result.backedUp = true;
    if (hasPrevious) {
      await (deps.remove || deleteFeedBackup)(idToken, previousSecret!);
      result.deletedPrevious = true;
    }
  } catch (err: any) {
    console.warn('[feed] Firestore backup failed:', String(err?.name || 'Error'));
  }
  return result;
}

/** Read the backup with no login (the feed URL has only the secret). */
export async function loadFeedBackup(secret: string): Promise<FeedBackup | null> {
  const url = firestoreDocUrl(`feeds/${feedDocId(secret)}`);
  if (!url) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS) });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Firestore ${res.status}`);
  const json: any = await res.json();
  const iv = String(json?.fields?.iv?.stringValue || '');
  const data = String(json?.fields?.data?.stringValue || '');
  if (!iv || !data) return null;
  const backup = decryptFeed(secret, iv, data);
  if (backup?.state?.secret !== secret) return null;
  return backup;
}
