import { Timestamp } from 'firebase-admin/firestore';
import type { Clock } from '../../adapters/clock.js';
import type { DriveStore } from '../../adapters/drive/types.js';
import type { Stt, VerbatimResult } from '../../adapters/stt.js';
import { InvalidTransitionError } from '../../domain/stateMachines.js';
import { raiseOpsAlert } from '../../internal/opsAlerts.js';
import type { EncodeOptions } from '../../lib/audio/encodeMp3.js';
import type { Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { requestWait } from '../../lib/requestTimeout.js';
import { CallSessionSchema } from '../../lib/schema/index.js';
import { log, type LogOptions } from '../../logger.js';
import type { CallSession, CallStatus } from '../../../shared/types/entities.js';
import type { AccountKind } from '../../../shared/types/common.js';
import { ACCOUNTS_COLLECTION } from '../account/paths.js';
import type { DriveAuthGuard } from '../media/authGuard.js';
import { ensureRecording, type RecordingFile, type RecordingSource, type RecordingTarget } from '../media/recording.js';
import type { MediaDeps } from '../media/types.js';
import { recordingDocPath } from '../media/paths.js';
import type { Llm } from '../../adapters/llm.js';
import { txReadPlan, type PlanTxReader } from '../plan/read.js';
import { commitReview, type ReviewAnalysis } from '../review/commit.js';
import {
  analyzeReview,
  buildFallbackTranscript,
  buildVerbatimTranscript,
  shouldAnalyze,
  type TranscriptBuild,
} from '../review/reviewRunner.js';
import type { AudioBufferStore, CallAudioBuffer } from './audioBuffer.js';
import { buildRecording, buildUserTimeline } from './materialMix.js';
import { callDocPath, callsCollectionPath } from './paths.js';
import type { CallService } from './callService.js';
import { callNotFound } from './errors.js';

/**
 * 통화 종료 처리(S3-1, 설계서 §5 종료 처리 순서). 한 통화의 순서:
 *   ① 종료(`ended`/`ended_interrupted`, CallModule) ② 마지막 조각을 최대 3초 기다리는 마감 ③ 서버 버퍼 + IndexedDB 조각을 `seq`로 병합
 *   ④ mp3 인코딩·업로드·검증(실패해도 계속) ⑤ VERBATIM STT 1회(입력은 섞기 전 사용자 PCM뿐) ⑥ 복기 원자 커밋 ⑦ 버퍼 삭제(④ 검증 성공과 ⑥ 커밋이 둘 다 끝난 뒤에만).
 * `POST /api/calls/:id/end`가 ①~⑥을 동기로 돌리고, 120초가 넘으면 `pending`으로 끝낸다. 나머지는 `reviews/run`이 이어서 한다.
 * 끊긴 통화(`ended_interrupted`)는 종료 즉시 녹음만 올리고, 복기는 종료 뒤 10분을 기다린다(IndexedDB 조각이 재접속으로 올라올 시간).
 */

export const END_SYNC_BUDGET_MS = 120_000;
export const CHUNK_GRACE_MS = 3_000;
export const INTERRUPTED_REVIEW_WAIT_MS = 10 * 60 * 1000;
/** 복기 커밋 재시도 간격(실패 1·2·3회째 뒤 +10·+20·+30분). 4회째 실패가 최종 실패다. */
export const REVIEW_RETRY_DELAYS_MS = [10, 20, 30].map((minutes) => minutes * 60 * 1000) as readonly number[];

export interface EndProcessorDeps {
  db: Db;
  clock: Clock;
  audio: AudioBufferStore;
  stt: Stt;
  drive: DriveStore;
  guard: DriveAuthGuard;
  driveRootFolderId?: string;
  /** 인코더 선택(시험이 ffmpeg 없는 경우를 흉내 낼 때). */
  encode?: EncodeOptions;
  /** 마감 대기(기본 `requestWait`, 최대 3초). */
  graceWait?: (ms: number) => Promise<void>;
  /** 동기 처리 예산(ms). 기본 120초. */
  syncBudgetMs?: number;
  sink?: LogOptions['sink'];
  /** 복기 LLM(S3-2, `role='review'`). 없으면 실수 탐지를 하지 않는다(로그에 `skipped`). 운영은 항상 준다. */
  reviewLlm?: Pick<Llm, 'generateJson'>;
  /** Plan 읽기(PlanModule 함수, 쓰기 없음). 기본 `txReadPlan`. */
  readPlan?: PlanTxReader;
}

export type ProcessResult = 'reviewed' | 'pending' | 'not_due' | 'busy';

interface CachedReview {
  build: TranscriptBuild;
  /** VERBATIM STT 원가. */
  cost_usd: number;
  hasMaterial: boolean;
}

/** 복기 LLM 결과 캐시(재시도 때 LLM을 다시 부르지 않는다). 분석하지 않았으면 `analysis: null`. */
interface CachedAnalysis {
  analysis: ReviewAnalysis | null;
}

const CALL_END_STATUSES: readonly CallStatus[] = ['ended', 'ended_interrupted'];

export class EndProcessor {
  private readonly inFlight = new Set<string>();
  private readonly recordingBuilds = new Map<string, Promise<RecordingFile | null>>();

  constructor(readonly deps: EndProcessorDeps) {}

  private get logOptions(): LogOptions {
    return { clock: this.deps.clock, ...(this.deps.sink ? { sink: this.deps.sink } : {}) };
  }

  private mediaDeps(): MediaDeps {
    const { db, drive, clock, guard } = this.deps;
    return {
      db,
      drive,
      clock,
      guard,
      raiseAlert: (code, accountKind, detail) => raiseOpsAlert(db, clock, code, accountKind, detail),
      ...(this.deps.sink ? { sink: this.deps.sink } : {}),
      ...(this.deps.driveRootFolderId ? { driveRootFolderId: this.deps.driveRootFolderId } : {}),
    };
  }

  private async readCall(uid: string, callId: string): Promise<CallSession | null> {
    const data = await this.deps.db.get(callDocPath(uid, callId));
    return data === null ? null : (CallSessionSchema.parse(data) as CallSession);
  }

  /** 녹음 mp3를 내어 주는 통로. 만들어 둔 mp3가 있으면 그것을(다시 인코딩하지 않는다), 없으면 버퍼에서 한 번 만든다. */
  recordingSource(uid: string, callId: string): RecordingSource {
    return {
      file: () => {
        const running = this.recordingBuilds.get(callId);
        if (running) return running;
        const build = this.buildRecordingFile(callId).finally(() => this.recordingBuilds.delete(callId));
        this.recordingBuilds.set(callId, build);
        return build;
      },
    };
  }

  private async buildRecordingFile(callId: string): Promise<RecordingFile | null> {
    const buffer = this.deps.audio.forCall(callId);
    const cached = await buffer.readRecordingCache();
    if (cached) {
      return {
        localPath: cached.path,
        bytes: cached.info.bytes,
        sha256: cached.info.sha256,
        durationSec: cached.info.duration_sec,
        tracks: cached.info.tracks,
      };
    }
    // 통화 중 쌓인 쓰기 대기열(폴더 생성 포함)이 끝나기 전에 폴더 유무를 보면 소리가 없다고 잘못 판정한다.
    await buffer.flush();
    if (!(await buffer.exists())) return null;
    const material = await buffer.load();
    const built = await buildRecording(material, this.deps.encode);
    if (built === null) return null;
    const localPath = await buffer.writeRecordingCache(built.mp3, built.info);
    return { localPath, bytes: built.info.bytes, sha256: built.info.sha256, durationSec: built.info.duration_sec, tracks: built.info.tracks };
  }

  private recordingTarget(call: CallSession): RecordingTarget {
    return { uid: call.uid, callId: call.call_id, accountKind: call.account_kind, date: kstDate(call.started_at.toDate()) };
  }

  /**
   * 끊긴 통화는 종료 즉시 녹음을 올린다(서버 임시 버퍼를 오래 두지 않는다). 업로드 실패는 던지지 않고 `upload_pending`으로 남는다.
   * 복기는 하지 않는다(10분 대기).
   */
  async recordInterrupted(uid: string, callId: string): Promise<void> {
    try {
      const call = await this.readCall(uid, callId);
      if (call === null || call.status === 'reviewed') return;
      await ensureRecording(this.mediaDeps(), this.recordingTarget(call), this.recordingSource(uid, callId));
      await this.maybeDeleteBuffer(uid, callId);
    } catch (error) {
      log({ stage: 'recording_interrupted', status: 'error', call_id: callId, extra: { error_name: error instanceof Error ? error.name : 'unknown' } }, this.logOptions);
    }
  }

  /** `CallRuntime`이 통화를 닫은 직후 부른다. 끊긴 통화만 녹음을 바로 올린다(기다리지 않는다). */
  onCallEnded(info: { uid: string; callId: string; status: CallStatus | null }): void {
    if (info.status === 'ended_interrupted') {
      void this.recordInterrupted(info.uid, info.callId);
    }
  }

  /** 버퍼를 지운다: 복기가 `reviewed`이고, 녹음이 `verified`(또는 녹음할 소리가 처음부터 없음)일 때만. */
  async maybeDeleteBuffer(uid: string, callId: string): Promise<boolean> {
    const call = await this.readCall(uid, callId);
    if (call === null || call.status !== 'reviewed') return false;
    const buffer = this.deps.audio.forCall(callId);
    if (!(await buffer.exists())) return false;
    const recording = await this.deps.db.get(recordingDocPath(uid, callId));
    if (recording === null) {
      const material = await buffer.load();
      if (material.userFrames.length > 0 || material.aiSegments.length > 0) return false;
    } else if (recording.upload_status !== 'verified') {
      return false;
    }
    await this.deps.audio.remove(callId);
    return true;
  }

  /** API-12. 사용자 종료 요청을 받아 종료 처리를 동기로 돌린다. */
  async endRequest(uid: string, callId: string, calls: CallService | undefined): Promise<'reviewed' | 'pending'> {
    let call = await this.readCall(uid, callId);
    if (call === null) throw callNotFound();
    if (call.status === 'reviewed') return 'reviewed';
    if (call.status === 'live') {
      const runtime = calls?.runtimeFor(uid);
      if (runtime && runtime.callId === callId) {
        await runtime.requestEnd('user_hangup');
        call = await this.readCall(uid, callId);
      }
    }
    if (call === null) throw callNotFound();
    if (!CALL_END_STATUSES.includes(call.status)) {
      throw new InvalidTransitionError('SM-1', call.status, 'reviewed');
    }
    const result = await this.processEnded(uid, callId, { deadlineAt: this.deps.clock.now().getTime() + (this.deps.syncBudgetMs ?? END_SYNC_BUDGET_MS) });
    return result === 'reviewed' ? 'reviewed' : 'pending';
  }

  /** `reviews/run`이 훑을 후보: 아직 복기 안 된 `ended`와, 종료 뒤 10분이 지난 `ended_interrupted`. */
  async listReviewCandidates(): Promise<Array<{ uid: string; callId: string }>> {
    const nowMs = this.deps.clock.now().getTime();
    const out: Array<{ uid: string; callId: string }> = [];
    for (const account of await this.deps.db.list(ACCOUNTS_COLLECTION)) {
      for (const status of CALL_END_STATUSES) {
        for (const row of await this.deps.db.list(callsCollectionPath(account.id), { field: 'status', op: '==', value: status })) {
          if (status === 'ended_interrupted') {
            const endedAt = row.data.ended_at;
            if (!(endedAt instanceof Timestamp) || nowMs - endedAt.toMillis() < INTERRUPTED_REVIEW_WAIT_MS) continue;
          }
          out.push({ uid: account.id, callId: row.id });
        }
      }
    }
    return out;
  }

  /**
   * ②~⑦. 같은 통화를 이 프로세스에서 두 곳이 동시에 처리하지 않는다(`busy`). 커밋은 트랜잭션이 이중 전환을 막는다.
   * `deadlineAt`(epoch ms)을 넘기면 다음 단계로 가지 않고 `pending`으로 끝낸다(지나간 일은 `review.json`에 남아 이어서 한다).
   */
  async processEnded(uid: string, callId: string, options: { deadlineAt?: number } = {}): Promise<ProcessResult> {
    const key = `${uid}/${callId}`;
    if (this.inFlight.has(key)) return 'busy';
    this.inFlight.add(key);
    try {
      return await this.processLocked(uid, callId, options.deadlineAt ?? null);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private pastDeadline(deadlineAt: number | null): boolean {
    return deadlineAt !== null && this.deps.clock.now().getTime() >= deadlineAt;
  }

  private async processLocked(uid: string, callId: string, deadlineAt: number | null): Promise<ProcessResult> {
    const { db, clock, stt } = this.deps;
    const call = await this.readCall(uid, callId);
    if (call === null) throw callNotFound();
    if (call.status === 'reviewed') {
      await this.maybeDeleteBuffer(uid, callId);
      return 'reviewed';
    }
    if (!CALL_END_STATUSES.includes(call.status)) {
      throw new InvalidTransitionError('SM-1', call.status, 'reviewed');
    }
    const nowMs = clock.now().getTime();
    if (call.status === 'ended_interrupted') {
      const endedMs = call.ended_at?.toMillis() ?? nowMs;
      if (nowMs - endedMs < INTERRUPTED_REVIEW_WAIT_MS) return 'not_due';
    }
    const buffer = this.deps.audio.forCall(callId);
    const state = await buffer.readReviewState();
    if (state.attempts > REVIEW_RETRY_DELAYS_MS.length) return 'not_due';
    if (state.next_retry_at_ms !== null && nowMs < state.next_retry_at_ms) return 'not_due';

    // ② 마감: 들어오는 마지막 조각을 최대 3초 기다린다(없으면 바로 간다).
    await this.waitForLastChunk(buffer);

    // ③ 병합
    const material = await buffer.load();
    const hasMaterial = material.userFrames.length > 0 || material.aiSegments.length > 0;

    // ④ 녹음 업로드. 실패·지연이 복기를 막지 않는다.
    if (hasMaterial) {
      try {
        await ensureRecording(this.mediaDeps(), this.recordingTarget(call), this.recordingSource(uid, callId));
      } catch (error) {
        log({ stage: 'recording_upload', status: 'error', call_id: callId, account_kind: call.account_kind, extra: { error_name: error instanceof Error ? error.name : 'unknown' } }, this.logOptions);
      }
    }
    if (this.pastDeadline(deadlineAt)) return 'pending';

    // ⑤ VERBATIM STT 1회. 이미 한 결과가 있으면 다시 부르지 않는다.
    let review = await buffer.readAux<CachedReview>('review.json');
    if (review === null) {
      let build: TranscriptBuild;
      let cost = 0;
      if (material.userFrames.length > 0) {
        const timeline = buildUserTimeline(material);
        let result: VerbatimResult | null = null;
        try {
          // 입력은 섞기 전 사용자 PCM뿐이다. AI 프레임은 들어가지 않는다.
          result = await stt.transcribeVerbatim({ pcm16k: new Uint8Array(timeline.pcm) });
        } catch (error) {
          log({ stage: 'stt', status: 'error', call_id: callId, account_kind: call.account_kind, extra: { error_name: error instanceof Error ? error.name : 'unknown' } }, this.logOptions);
          await raiseOpsAlert(db, clock, 'STT_FAILED', call.account_kind, 'verbatim stt failed').catch(() => undefined);
        }
        if (result) {
          const startedMs = material.meta?.started_at_ms ?? call.started_at.toMillis();
          const liveStartMs = material.meta?.live_start_ms ?? startedMs;
          build = buildVerbatimTranscript({ result, timeline, live: material.live, liveShiftMs: Math.max(0, liveStartMs - startedMs) });
          cost = result.cost_usd;
        } else {
          build = buildFallbackTranscript(material.live);
        }
      } else {
        build = buildFallbackTranscript(material.live);
      }
      review = { build, cost_usd: cost, hasMaterial };
      await buffer.writeAux('review.json', review);
    }
    if (this.pastDeadline(deadlineAt)) return 'pending';

    // ⑤-2 복기 LLM 분석(S3-2). 이미 한 결과가 있으면 다시 부르지 않는다. `live_fallback`·사용자 발화 0턴은 부르지 않는다.
    let cachedAnalysis = await buffer.readAux<CachedAnalysis>('review_llm.json');
    if (cachedAnalysis === null) {
      let analysis: ReviewAnalysis | null = null;
      if (shouldAnalyze(review.build)) {
        if (this.deps.reviewLlm) {
          try {
            analysis = await analyzeReview({ db, clock, llm: this.deps.reviewLlm, uid, retrievalTargets: call.retrieval_targets, build: review.build });
          } catch (error) {
            log({ stage: 'review_llm', status: 'error', call_id: callId, account_kind: call.account_kind, extra: { error_name: error instanceof Error ? error.name : 'unknown' } }, this.logOptions);
            await this.recordCommitFailure(buffer, call, error);
            return 'pending';
          }
        } else {
          log({ stage: 'review_llm', status: 'skipped', call_id: callId, account_kind: call.account_kind }, this.logOptions);
        }
      }
      cachedAnalysis = { analysis };
      await buffer.writeAux('review_llm.json', cachedAnalysis);
    }
    if (review.build.source === 'live_fallback') {
      // VERBATIM 전사가 없으면 실수 탐지·졸업을 하지 않는다. 경보는 하루·계정 종류당 한 건으로 모인다.
      await raiseOpsAlert(db, clock, 'STT_FAILED', call.account_kind, 'review on live_fallback transcript').catch(() => undefined);
    }
    if (this.pastDeadline(deadlineAt)) return 'pending';

    // ⑥ 복기 원자 커밋
    let commit;
    try {
      commit = await commitReview({ db, clock, readPlan: this.deps.readPlan ?? txReadPlan }, uid, callId, {
        transcript: review.build,
        hasMaterial: review.hasMaterial,
        sttCostUsd: review.cost_usd,
        analysis: cachedAnalysis.analysis,
      });
    } catch (error) {
      await this.recordCommitFailure(buffer, call, error);
      return 'pending';
    }
    const reviewCost = cachedAnalysis.analysis?.cost_usd ?? 0;
    log(
      {
        stage: 'review_commit',
        status: 'ok',
        call_id: callId,
        account_kind: call.account_kind,
        cost_usd: review.cost_usd + reviewCost,
        extra: {
          source: review.build.source,
          user_turns: review.build.userTurns,
          turns: review.build.turns.length,
          ...(commit.committed
            ? {
                qualified: commit.qualified,
                new_mistakes: commit.new_mistakes,
                asked_phrases: commit.asked_phrases,
                graduated: commit.graduated,
                retry_unaided: commit.retry_unaided,
                back_to_lecture: commit.back_to_lecture,
                not_elicited: commit.not_elicited,
                repeats: commit.repeats,
                promoted: commit.promoted,
                rejected_repeats: commit.rejected_repeats,
                dropped_over_cap: commit.dropped.over_cap,
                dropped_no_evidence: commit.dropped.evidence_not_found,
              }
            : { committed: false }),
        },
      },
      this.logOptions,
    );

    // ⑦ 버퍼 삭제(녹음이 검증됐을 때만)
    await this.maybeDeleteBuffer(uid, callId).catch(() => undefined);
    return 'reviewed';
  }

  private async waitForLastChunk(buffer: CallAudioBuffer): Promise<void> {
    if (!buffer.hasPendingChunks) {
      await buffer.flush();
      return;
    }
    const wait = this.deps.graceWait ?? ((ms: number) => requestWait(ms).then(() => undefined));
    await Promise.race([buffer.waitForChunks(), wait(CHUNK_GRACE_MS)]);
  }

  private async recordCommitFailure(buffer: CallAudioBuffer, call: CallSession, error: unknown): Promise<void> {
    const state = await buffer.readReviewState();
    const attempts = state.attempts + 1;
    const delay = REVIEW_RETRY_DELAYS_MS[attempts - 1];
    const nextMs = delay === undefined ? null : this.deps.clock.now().getTime() + delay;
    await buffer.writeReviewState({ attempts, next_retry_at_ms: nextMs }).catch(() => undefined);
    log(
      { stage: 'review_commit', status: 'error', call_id: call.call_id, account_kind: call.account_kind, extra: { attempts, error_name: error instanceof Error ? error.name : 'unknown' } },
      this.logOptions,
    );
    if (delay === undefined) {
      await raiseOpsAlert(this.deps.db, this.deps.clock, 'REVIEW_COMMIT_FAILED', call.account_kind as AccountKind, `review commit failed attempts=${attempts}`).catch(() => undefined);
    }
  }
}
