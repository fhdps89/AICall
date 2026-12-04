import { Timestamp } from 'firebase-admin/firestore';
import type { AccountKind, KstDate } from '../../../shared/types/common.js';
import type { LectureJob, Mistake } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import type { Llm } from '../../adapters/llm.js';
import type { Tts } from '../../adapters/tts.js';
import {
  LECTURE_RETRY_DELAY_MS,
  LECTURE_STAGE_ATTEMPTS_MAX,
  LECTURE_TARGET_SEC,
  LECTURE_UPLOAD_ATTEMPTS_MAX,
  LECTURE_UPLOAD_DEADLINE_KST,
} from '../../config/caps.js';
import { assertTransition, type LECTURE_JOB_FAILURE_REASONS } from '../../domain/stateMachines.js';
import { raiseOpsAlert } from '../../internal/opsAlerts.js';
import type { EncodeOptions } from '../../lib/audio/encodeMp3.js';
import type { Db } from '../../lib/firestore.js';
import { kstAt } from '../../lib/kstDate.js';
import { AccountSchema, MistakeSchema } from '../../lib/schema/index.js';
import { log, type LogOptions } from '../../logger.js';
import { accountDocPath } from '../account/paths.js';
import { readUsage, txReadUsage } from '../call/dailyLimit.js';
import { ttsFailedCapReached } from '../caps/limits.js';
import { MediaError } from '../media/errors.js';
import { MAX_AUDIO_BYTES } from '../media/paths.js';
import { deleteDriveFile } from '../media/remove.js';
import type { MediaDeps } from '../media/types.js';
import { uploadMedia, type UploadOk } from '../media/upload.js';
import { LectureAudioStore, type StoredLectureAudio } from './audioStore.js';
import { LeaseLostError, acquireLease, fencedUpdate, heartbeat, releaseLease, txAssertLease, type Lease } from './lease.js';
import { buildLectureAudio, decideLength, timelineDurationSec, withinLectureRange } from './lengthFit.js';
import { mistakeDocPath } from './paths.js';
import { LENGTH_CORRECTED, errorCodeOf, lengthStateOf, withLengthState, type LengthState } from './lengthMark.js';
import { LectureLlmTransientError } from './prompts.js';
import { generateQuiz } from './quiz.js';
import { commitReady, nextVersionNo } from './readyCommit.js';
import { generateScript } from './script.js';
import { SynthesisFailedError, segmentScript, synthesizeSegments } from './tts.js';
import { txIncrementLectureUsage } from './usage.js';

/**
 * 강의 잡 실행기(설계서 §4.3·§8): `script → quiz → tts(합성·길이 맞춤·인코딩·업로드·검증) → ready 커밋`.
 *  - 단계마다 결과를 잡 문서에 펜싱 저장한다. 다시 시작하면 저장된 단계부터 이어 간다(멱등).
 *  - `stage_attempts`: 지금 단계의 시도 수(첫 시도·길이 보정 재합성 포함, 최대 3). 단계를 넘기면 0으로 되돌린다.
 *    일시 실패(STEP_TIMEOUT·429)는 세지 않고 10분 쿨다운(`next_retry_at`)만 건다.
 *  - `upload_attempts`: 업로드·검증 시도 수(최대 15). 자동 잡은 첫 시도 뒤 재시도를 06:30(KST)까지만 한다.
 *  - 실패·폐기된 합성 초는 `tts_sec_failed`에만 더하고, 600초에 이르면 `failed(TTS_FAILED_CAP)`.
 *  - 실패 전이(`stage_attempts_exhausted`·`upload_attempts_exhausted`·`AUDIO_TOO_LARGE`·`TTS_FAILED_CAP`)마다 `LECTURE_FAILED` 경보.
 */

export interface LectureRunnerDeps {
  db: Db;
  clock: Clock;
  llm: Pick<Llm, 'generateJson'>;
  tts: Tts;
  media: MediaDeps;
  audioStore: LectureAudioStore;
  encode?: EncodeOptions;
  /** 업로드 전 크기 상한(기본 15MB). 시험이 낮춘다. */
  maxAudioBytes?: number;
  sink?: LogOptions['sink'];
}

export type RunOutcome = 'ready' | 'failed' | 'retry_later' | 'yielded' | 'skipped' | 'lease_lost';

export interface RunResult {
  outcome: RunOutcome;
  job: LectureJob | null;
}

export interface RunOptions {
  /** 이 시각(ms, deps.clock 기준)이 지나면 다음 단계 경계에서 리스를 반납하고 멈춘다. */
  deadlineMs?: number;
}

type FailureReason = (typeof LECTURE_JOB_FAILURE_REASONS)[number];

class Stop extends Error {
  constructor(readonly outcome: RunOutcome) {
    super(outcome);
  }
}

async function accountKindOf(db: Db, uid: string): Promise<AccountKind> {
  const data = await db.get(accountDocPath(uid));
  if (data === null) return 'test';
  return AccountSchema.parse(data).kind as AccountKind;
}

/** 잡의 재료(고정 `mistake_ids` 순서). 지워진 실수는 빠진다. */
export async function loadMaterials(db: Pick<Db, 'get'>, uid: string, ids: readonly string[]): Promise<Mistake[]> {
  const out: Mistake[] = [];
  for (const id of ids) {
    const data = await db.get(mistakeDocPath(uid, id));
    if (data !== null) out.push(MistakeSchema.parse(data) as Mistake);
  }
  return out;
}

class JobRun {
  private kind: AccountKind = 'test';
  private extraCost = 0;

  constructor(
    private readonly deps: LectureRunnerDeps,
    private readonly lease: Lease,
    private readonly options: RunOptions,
  ) {}

  private get job(): LectureJob {
    return this.lease.job;
  }

  private logOptions(): LogOptions {
    return { clock: this.deps.clock, ...(this.deps.sink ? { sink: this.deps.sink } : {}) };
  }

  private nowMs(): number {
    return this.deps.clock.now().getTime();
  }

  async run(): Promise<RunOutcome> {
    this.kind = await accountKindOf(this.deps.db, this.lease.uid);
    try {
      for (;;) {
        if (this.options.deadlineMs !== undefined && this.nowMs() >= this.options.deadlineMs) {
          await releaseLease(this.deps, this.lease);
          return 'yielded';
        }
        const stage = this.job.stage;
        if (stage === 'script') await this.scriptStage();
        else if (stage === 'quiz') await this.quizStage();
        else if (stage === 'tts') {
          const outcome = await this.ttsStage();
          if (outcome !== 'continue') return outcome;
        }
        else throw new Error(`lecture job in generating with stage=${stage}`);
      }
    } catch (error) {
      if (error instanceof Stop) return error.outcome;
      throw error;
    }
  }

  // --- 공통 -----------------------------------------------------------------

  /** `last_error`에 쓸 값: 오류 코드 앞에 길이 보정 표시를 보존한다(`state`를 주면 그 표시로 바꾼다). */
  private lastErrorFor(code: string | null, state: LengthState = lengthStateOf(this.job.last_error)): string | null {
    return withLengthState(state, code);
  }

  private async fail(reason: FailureReason, lastError: string = reason): Promise<never> {
    assertTransition('SM-3', 'generating', 'failed', { failure_reason: reason });
    await releaseLease(this.deps, this.lease, {
      status: 'failed',
      last_error: this.lastErrorFor(lastError),
      next_retry_at: null,
      cost_usd: this.costSoFar(),
    });
    await this.deps.audioStore.remove(this.lease.uid, this.lease.date).catch(() => undefined);
    await raiseOpsAlert(this.deps.db, this.deps.clock, 'LECTURE_FAILED', this.kind, `lecture job failed reason=${reason}`).catch(() => undefined);
    log({ stage: 'lecture_job', status: 'failed', extra: { reason, last_error: lastError } }, this.logOptions());
    throw new Stop('failed');
  }

  private costSoFar(): number {
    const total = this.job.cost_usd + this.extraCost;
    this.extraCost = 0;
    return total;
  }

  /** 일시 실패: 이번 시도를 세지 않고 10분 쿨다운. */
  private async retryLater(lastError: string, undoAttempt: boolean, at?: Date, state?: LengthState): Promise<never> {
    const nextRetry = at ?? new Date(this.nowMs() + LECTURE_RETRY_DELAY_MS);
    await releaseLease(this.deps, this.lease, {
      ...(undoAttempt ? { stage_attempts: Math.max(0, this.job.stage_attempts - 1) } : {}),
      last_error: this.lastErrorFor(lastError, state),
      next_retry_at: Timestamp.fromDate(nextRetry),
      cost_usd: this.costSoFar(),
    });
    throw new Stop('retry_later');
  }

  /** 지금 단계 시도를 하나 시작한다. 이미 3회면 failed(stage_attempts_exhausted). */
  private async beginAttempt(): Promise<void> {
    if (this.job.stage_attempts >= LECTURE_STAGE_ATTEMPTS_MAX) {
      await this.fail('stage_attempts_exhausted', errorCodeOf(this.job.last_error) ?? 'stage_attempts_exhausted');
    }
    await fencedUpdate(this.deps, this.lease, { stage_attempts: this.job.stage_attempts + 1, next_retry_at: null });
  }

  private async stageFailed(code: string): Promise<void> {
    await fencedUpdate(this.deps, this.lease, { last_error: this.lastErrorFor(code), cost_usd: this.costSoFar() });
    log({ stage: 'lecture_job', status: 'stage_failed', extra: { stage: this.job.stage, attempts: this.job.stage_attempts, error: code } }, this.logOptions());
  }

  private async materials(): Promise<Mistake[]> {
    const materials = await loadMaterials(this.deps.db, this.lease.uid, this.job.mistake_ids);
    if (materials.length === 0) await this.fail('stage_attempts_exhausted', 'NO_MATERIALS');
    return materials;
  }

  /** 실패·폐기 합성 초를 `tts_sec_failed`에 더한다(펜싱). 상한에 이르면 failed(TTS_FAILED_CAP). */
  private async addFailedSec(sec: number): Promise<void> {
    const { uid, date } = this.lease;
    const total = await this.deps.db.runTransaction(async (tx) => {
      await txAssertLease(tx, this.lease);
      const usage = await txReadUsage(tx, uid, date);
      if (sec <= 0) return usage?.tts_sec_failed ?? 0;
      return txIncrementLectureUsage(tx, usage, { uid, date, accountKind: this.kind, now: this.deps.clock.now(), ttsSecFailed: sec }).tts_sec_failed;
    });
    if (ttsFailedCapReached(this.kind, total)) await this.fail('TTS_FAILED_CAP');
  }

  // --- 단계 -----------------------------------------------------------------

  private async scriptStage(): Promise<void> {
    const materials = await this.materials();
    await this.beginAttempt();
    try {
      const result = await generateScript(this.deps.llm, materials);
      this.extraCost += result.cost_usd;
      await fencedUpdate(this.deps, this.lease, {
        script_text: result.script_text,
        stage: 'quiz',
        stage_attempts: 0,
        last_error: null,
        cost_usd: this.costSoFar(),
      });
    } catch (error) {
      if (error instanceof LeaseLostError || error instanceof Stop) throw error;
      if (error instanceof LectureLlmTransientError) await this.retryLater(error.code, true);
      await this.stageFailed(error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'SCRIPT_FAILED');
    }
  }

  private async quizStage(): Promise<void> {
    const materials = await this.materials();
    await this.beginAttempt();
    try {
      const result = await generateQuiz(this.deps.llm, materials);
      this.extraCost += result.cost_usd;
      await fencedUpdate(this.deps, this.lease, {
        quiz_items: result.quiz_items,
        stage: 'tts',
        stage_attempts: 0,
        last_error: null,
        cost_usd: this.costSoFar(),
      });
    } catch (error) {
      if (error instanceof LeaseLostError || error instanceof Stop) throw error;
      if (error instanceof LectureLlmTransientError) await this.retryLater(error.code, true);
      await this.stageFailed(error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'QUIZ_FAILED');
    }
  }

  /**
   * TTS 단계: 로컬 MP3가 있으면 업로드만, 없으면 저장된 `script_text`로 합성부터.
   *  - 업로드를 이미 시도한 잡(`upload_attempts > 0`)에서 로컬 파일이 없어 다시 합성하면, 그 재합성 초는 실패 합성으로 보고
   *    `tts_sec_failed`에 더한다(설계서 TG 4512 2-3). 같은 합성을 또 버려도 두 번 더하지 않는다.
   *  - 길이가 범위 밖이면 대본만 길이 보정해 **1회만** 다시 합성한다(`LENGTH_CORRECTED` 표시). 보정본도 범위 밖이면 커밋하지 않고 failed.
   */
  private async ttsStage(): Promise<RunOutcome | 'continue'> {
    const { uid, date } = this.lease;
    let lostFileHandled = false;
    for (;;) {
      const scriptText = this.job.script_text;
      if (scriptText === null) {
        // 대본이 없으면 대본 단계로 되돌린다(정상 흐름에서는 생기지 않는다).
        await fencedUpdate(this.deps, this.lease, { stage: 'script', stage_attempts: 0 });
        return 'continue';
      }
      const lengthState = lengthStateOf(this.job.last_error);
      if (lengthState.kind === 'pending') {
        // 미뤄진 길이 보정을 먼저 한다(수정 전 대본을 다시 합성하지 않는다).
        await this.correctLength(scriptText, lengthState.measuredSec);
        continue;
      }
      const stored = await this.deps.audioStore.load(uid, date, scriptText);
      if (stored !== null) return this.uploadStage(stored);
      const lostFileResynth = !lostFileHandled && this.job.upload_attempts > 0;
      lostFileHandled = true;

      const usage = await readUsage(this.deps.db, uid, date);
      if (ttsFailedCapReached(this.kind, usage?.tts_sec_failed ?? 0)) await this.fail('TTS_FAILED_CAP');
      await this.beginAttempt();
      const synthesized = await this.synthesizeOnce(scriptText);
      if (synthesized === null) continue;
      let counted = false;
      if (lostFileResynth) {
        await this.addFailedSec(synthesized.synthesizedSec);
        counted = true;
      }
      const discard = async (): Promise<void> => {
        if (!counted) await this.addFailedSec(synthesized.synthesizedSec);
        counted = true;
      };
      const { segments, durationSec } = synthesized;
      const decision = decideLength(durationSec);
      if (decision.kind === 'resynth') {
        await discard();
        await this.lengthOutOfRange(scriptText, durationSec);
        continue;
      }
      const audio = await buildLectureAudio(segments, decision.padSec, this.deps.encode ?? {});
      const maxBytes = this.deps.maxAudioBytes ?? MAX_AUDIO_BYTES.lecture;
      if (audio.mp3.length > maxBytes) {
        await discard();
        await this.fail('AUDIO_TOO_LARGE');
      }
      if (!withinLectureRange(audio.durationSec)) {
        await discard();
        await this.lengthOutOfRange(scriptText, audio.durationSec);
        continue;
      }
      const saved = await this.deps.audioStore.save(uid, date, audio.mp3, audio.durationSec, scriptText);
      await heartbeat(this.deps, this.lease);
      return this.uploadStage(saved);
    }
  }

  /**
   * 합성 길이가 범위 밖일 때. 이미 보정본이면 failed(추가 보정·합성 없음).
   * 아니면 대본만 길이 보정한다(성공하면 `LENGTH_CORRECTED`, 다음 반복이 1회 재합성).
   */
  private async lengthOutOfRange(scriptText: string, durationSec: number): Promise<void> {
    const code = `LENGTH_OUT_OF_RANGE:${Math.round(durationSec)}`;
    if (lengthStateOf(this.job.last_error).kind === 'corrected') {
      await this.fail('stage_attempts_exhausted', code);
    }
    await this.stageFailed(code);
    if (this.job.stage_attempts >= LECTURE_STAGE_ATTEMPTS_MAX) await this.fail('stage_attempts_exhausted', code);
    await this.correctLength(scriptText, durationSec);
  }

  /** 한 번 합성한다. 일시 실패면 쿨다운을 걸고 멈춘다. 단계 실패면 null(다음 시도). */
  private async synthesizeOnce(scriptText: string): Promise<{ segments: Awaited<ReturnType<typeof synthesizeSegments>>['segments']; durationSec: number; synthesizedSec: number } | null> {
    const segments = segmentScript(scriptText);
    try {
      const result = await synthesizeSegments(this.deps.tts, segments, { beforeSegment: () => heartbeat(this.deps, this.lease) });
      this.extraCost += result.costUsd;
      return {
        segments: result.segments,
        durationSec: timelineDurationSec(result.segments.map((segment) => segment.durationSec)),
        synthesizedSec: result.synthesizedSec,
      };
    } catch (error) {
      if (!(error instanceof SynthesisFailedError)) throw error;
      this.extraCost += error.costUsd;
      await this.addFailedSec(error.synthesizedSec);
      if (error.ttsError.transient) await this.retryLater(error.ttsError.code, true);
      await this.stageFailed(error.ttsError.code);
      return null;
    }
  }

  /**
   * 대본만 길이 보정한다(퀴즈·재료는 그대로). 성공하면 새 대본과 `LENGTH_CORRECTED`를 저장한다.
   * 일시 실패(429·타임아웃)면 `LENGTH_PENDING` 표시로 10분 쿨다운(다시 시작하면 보정부터), 그 밖의 실패면 failed.
   * 어느 쪽이든 수정 전 대본을 다시 합성하지 않는다.
   */
  private async correctLength(previousScript: string, measuredSec: number): Promise<void> {
    const materials = await this.materials();
    try {
      const result = await generateScript(this.deps.llm, materials, { measured_sec: measuredSec, target_sec: LECTURE_TARGET_SEC, previous_script: previousScript });
      this.extraCost += result.cost_usd;
      await fencedUpdate(this.deps, this.lease, { script_text: result.script_text, last_error: LENGTH_CORRECTED, cost_usd: this.costSoFar() });
    } catch (error) {
      if (error instanceof LeaseLostError || error instanceof Stop) throw error;
      if (error instanceof LectureLlmTransientError) {
        await this.retryLater(error.code, false, undefined, { kind: 'pending', measuredSec });
      }
      await this.fail('stage_attempts_exhausted', 'LENGTH_CORRECTION_FAILED');
    }
  }

  private async uploadStage(stored: StoredLectureAudio): Promise<RunOutcome> {
    const { uid, date } = this.lease;
    const job = this.job;
    if (job.upload_attempts >= LECTURE_UPLOAD_ATTEMPTS_MAX) await this.fail('upload_attempts_exhausted', errorCodeOf(job.last_error) ?? 'upload_attempts_exhausted');
    if (job.trigger === 'auto' && job.upload_attempts > 0 && this.nowMs() > kstAt(date, LECTURE_UPLOAD_DEADLINE_KST).getTime()) {
      await this.fail('upload_attempts_exhausted', 'UPLOAD_DEADLINE_PASSED');
    }
    if (stored.bytes > (this.deps.maxAudioBytes ?? MAX_AUDIO_BYTES.lecture)) await this.fail('AUDIO_TOO_LARGE');
    await fencedUpdate(this.deps, this.lease, { upload_attempts: job.upload_attempts + 1, cost_usd: this.costSoFar() });
    const versionNo = await nextVersionNo(this.deps.db, uid, date);
    let result;
    try {
      result = await uploadMedia(this.deps.media, {
        kind: 'lecture',
        versionNo,
        uid,
        accountKind: this.kind,
        date,
        localPath: stored.localPath,
        bytes: stored.bytes,
        sha256: stored.sha256,
      });
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      return this.retryLater(error.code, false);
    }
    if (result.status === 'deferred') return this.retryLater('DRIVE_RATE_LIMITED', false, result.nextRetryAt);
    if (result.status === 'failed') {
      if (result.reason === 'too_large') await this.fail('AUDIO_TOO_LARGE');
      return this.retryLater(`UPLOAD_${result.reason}`, false);
    }
    return this.commit(stored, versionNo, result);
  }

  private async commit(stored: StoredLectureAudio, versionNo: number, upload: UploadOk): Promise<RunOutcome> {
    const { uid, date } = this.lease;
    let committed;
    try {
      committed = await commitReady(this.deps, this.lease, {
        accountKind: this.kind,
        versionNo,
        scriptText: this.job.script_text as string,
        quizItems: this.job.quiz_items,
        audio: { bytes: stored.bytes, sha256: stored.sha256, durationSec: stored.durationSec },
        upload,
        costUsd: this.extraCost,
      });
    } catch (error) {
      // 리스를 잃었으면 방금 올린 파일은 어디에도 기록되지 않는다. 바로 지워 고아 파일을 남기지 않는다.
      await deleteDriveFile(
        this.deps.media,
        { uid, accountKind: this.kind, kind: 'lecture', path: upload.drivePath, fileId: upload.fileId },
        { successAction: 'delete' },
      ).catch(() => undefined);
      throw error;
    }
    this.extraCost = 0;
    this.lease.job = committed.job;
    // 새 본 검증·커밋이 끝난 뒤에만 옛 본을 지운다.
    if (committed.previous !== null) {
      await deleteDriveFile(
        this.deps.media,
        { uid, accountKind: this.kind, kind: 'lecture', path: committed.previous.drivePath, fileId: committed.previous.driveFileId },
        { successAction: 'delete' },
      ).catch(() => undefined);
    }
    await this.deps.audioStore.remove(uid, date).catch(() => undefined);
    log({ stage: 'lecture_job', status: 'ready', extra: { version_no: versionNo, duration_sec: stored.durationSec, promoted: committed.promoted.length } }, this.logOptions());
    return 'ready';
  }
}

/** 잡 하나를 리스를 잡고 끝(ready·failed)이나 쿨다운·예산 소진까지 돌린다. 리스를 못 잡으면 'skipped'. */
export async function runLectureJob(deps: LectureRunnerDeps, uid: string, date: KstDate, options: RunOptions = {}): Promise<RunResult> {
  const lease = await acquireLease(deps, uid, date);
  if (lease === null) return { outcome: 'skipped', job: null };
  try {
    const outcome = await new JobRun(deps, lease, options).run();
    return { outcome, job: lease.job };
  } catch (error) {
    if (error instanceof LeaseLostError) return { outcome: 'lease_lost', job: null };
    // 예상하지 못한 오류: 리스를 반납하고 10분 뒤 다시 잡게 한다(단계 시도 수는 이미 올라가 있다).
    await releaseLease(deps, lease, { last_error: withLengthState(lengthStateOf(lease.job.last_error), 'INTERNAL'), next_retry_at: Timestamp.fromMillis(deps.clock.now().getTime() + LECTURE_RETRY_DELAY_MS) }).catch(() => undefined);
    throw error;
  }
}
