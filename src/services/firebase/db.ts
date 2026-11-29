import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  collection,
  getDocs,
  writeBatch,
  runTransaction,
  arrayUnion,
  query,
  where,
  orderBy,
  limit,
} from "firebase/firestore";
import { db, auth } from "./config";
import { DEFAULT_VOICE, normalizeVoiceName } from "../../config/voices";
import { normalizeLessonsPerCall } from "../../data/planValidation";
import { planApplyOutcome, planRevertOutcome, referencedGoalIds } from "../../data/planChangeApply";
import { QA_PREVIEW_APPLY_REPLY } from "../../data/coachProposalGate";
import type { CoachInfoCard } from "../../data/progressAdjust";
import { firstLessonIndex, goalAdvanceAfterCompletedCall, lastLessonIndex } from "../../data/lessonPace";
import type { ReviewTiming } from "../review/reviewTiming";
import type { CallCorrection } from "../call/correctionMemo";
import {
  DEFAULT_STALE_SESSION_MS,
  isInterruptedSession,
} from "../session/interruptedSession";
import { kstDateStr } from "../usage/learningLog";
import { isBlankWeakPoints, type WeakPointField } from "../../data/weakPoints";
import { selectDueMistakes } from "../mistakes/mistakeLoadState";
import { applyMistakeOutcome, type MistakeEvent, type MistakeOutcome } from "../mistakes/mistakeTransition";

export { isInterruptedSession };

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export interface UserProfileData {
  email: string;
  job: string;
  surveyTopics: string;
  phillyRole: string;
  /** Recent weak points shown to the tutor (Settings → 프롬프트 변수) */
  opicWeakPoints?: string;
  phillyWeakPoints?: string;
  travelWeakPoints?: string;
  /**
   * Weak points written automatically after a review (PG-09), one line per recent mistake. A non-empty value in the
   * matching manual field above always wins; these are never shown as the learner's own input.
   */
  autoWeakPoints?: { opic?: string; philly?: string; travel?: string };
  /** IANA time zone for weekday / date keys (PG-10). Missing = "Asia/Seoul". */
  timeZone?: string;
  sttEngine: string;
  ttsEngine: string;
  lectureTime: string;
  feedSecret: string;
  initialProgressConfigured: boolean;
  updatedAt: string;
}

export interface GoalLesson {
  index: number;
  title: string;
  completed?: boolean;
  /** Episode/scene notes injected into the call prompt (PG-08), e.g. a Bluey episode summary. */
  summary?: string;
  /** Key lines or expressions of this lesson, injected with `summary`. */
  keyLines?: string[];
}

export interface GoalData {
  id: string;
  title: string;
  type: string;
  why: string;
  priority: number;
  tutorPrompt: string;
  lessons: GoalLesson[];
  nextLessonIndex: number;
  lessonsPerCall?: number;
  status: "active" | "paused" | "done";
  deadline?: string; // ISO date string (e.g. OPIc test date)
  /**
   * Version of the default seed (tutorPrompt + lessons) this document was written from (PG-06). A document
   * below the app's seed version gets only tutorPrompt/lessons/seedVersion refreshed at boot; progress
   * fields are never touched. Missing = 0.
   */
  seedVersion?: number;
  updatedAt: string;
}

// ----------------------------------------------------
// B-9 & B-11 Coach, Plan & Automation Interfaces
// ----------------------------------------------------

export interface WeeklyPattern {
  mon: string[];
  tue: string[];
  wed: string[];
  thu: string[];
  fri: string[];
  sat: string[];
  sun: string[];
}

export interface UserPlanData {
  weeklyPattern: WeeklyPattern;
  minutesPerDay: number;
  updatedAt: string;
}

export const DEFAULT_WEEKLY_PATTERN: WeeklyPattern = {
  mon: ["opic"],
  tue: ["philly"],
  wed: ["bluey"],
  thu: ["philly"],
  fri: ["travel"],
  sat: ["opic"],
  sun: [],
};

export interface PlanChangeSnapshot {
  plan?: Partial<UserPlanData>;
  goals?: Record<
    string,
    {
      nextLessonIndex?: number;
      lessonsPerCall?: number;
      deadline?: string;
      status?: "active" | "paused" | "done";
    }
  >;
}

export interface PlanChangeData {
  id: string;
  requestedText: string;
  summary: string;
  before: PlanChangeSnapshot;
  after: PlanChangeSnapshot;
  status: "proposed" | "approved" | "rejected" | "reverted";
  at: string;
  appliedAt?: string;
  qaPreview?: boolean;
  /** "system": proposed by the app itself (not by the coach in a chat), so the 10-minute reply window does not apply. */
  source?: "coach" | "system";
  /** De-duplication key of a system proposal, e.g. "opic_mock:2026-12-13". */
  systemKey?: string;
  /** Last moment a system proposal can still be approved (the exam day, YYYY-MM-DD). */
  expiresAt?: string;
}

export interface CoachMemoryData {
  constraints: string[];
  preferences: string[];
  weakPoints: string[];
  updatedAt: string;
}

export interface CoachMessageData {
  id: string;
  role: "user" | "coach" | "system";
  text: string;
  at: string;
  planChangeId?: string;
  planChange?: PlanChangeData;
  infoCard?: CoachInfoCard;
}

export interface UserSettingsData {
  coachNudges: string[];
  voiceName?: string;
  updatedAt?: string;
}

/**
 * Fetch or initialize the user's profile
 */
export async function getUserProfile(userId: string): Promise<UserProfileData | null> {
  const userRef = doc(db, "users", userId);
  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) return null;
    return snap.data() as UserProfileData;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `users/${userId}`);
  }
}

/**
 * Save or update user profile
 */
export async function saveUserProfile(
  userId: string,
  data: Partial<UserProfileData>
): Promise<void> {
  const userRef = doc(db, "users", userId);
  try {
    await setDoc(userRef, { ...data, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}`);
  }
}

/**
 * PG-09: write the weak-point lines made from a review into the profile (`autoWeakPoints.<field>`). The learner's own
 * text in the matching manual field always wins, so nothing is written (and null is returned) when there is one.
 * Returns what is now stored, or null when nothing was written.
 */
export async function saveAutoWeakPoints(
  userId: string,
  field: WeakPointField,
  text: string
): Promise<{ field: WeakPointField; text: string } | null> {
  const userRef = doc(db, "users", userId);
  try {
    const snap = await getDoc(userRef);
    const profile = (snap.exists() ? snap.data() : {}) as UserProfileData;
    const manual = field === "opic" ? profile.opicWeakPoints : field === "philly" ? profile.phillyWeakPoints : profile.travelWeakPoints;
    if (!isBlankWeakPoints(manual)) return null;
    await setDoc(userRef, { autoWeakPoints: { [field]: text } }, { merge: true });
    return { field, text };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}`);
  }
}

/**
 * Fetch all goals for a user
 */
export async function getUserGoals(userId: string): Promise<GoalData[]> {
  const goalsCol = collection(db, "users", userId, "goals");
  try {
    const snap = await getDocs(goalsCol);
    return snap.docs.map((docSnap) => ({ id: docSnap.id, ...(docSnap.data() as Omit<GoalData, "id">) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `users/${userId}/goals`);
  }
}

/**
 * Save or update an individual goal
 */
export async function saveUserGoal(userId: string, goal: GoalData): Promise<void> {
  const goalRef = doc(db, "users", userId, "goals", goal.id);
  try {
    await setDoc(goalRef, { ...goal, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/goals/${goal.id}`);
  }
}

/**
 * Update next lesson index for a goal
 */
export async function updateGoalProgress(
  userId: string,
  goalId: string,
  nextLessonIndex: number,
  opts: { reactivate?: boolean } = {}
): Promise<void> {
  const goalRef = doc(db, "users", userId, "goals", goalId);
  try {
    await updateDoc(goalRef, {
      nextLessonIndex,
      // A finished ("done") track whose lesson the learner picks again by hand is active again (PG-01).
      ...(opts.reactivate ? { status: "active" } : {}),
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/goals/${goalId}`);
  }
}

/**
 * Save the learner's chosen lessons for several goals in ONE batch, so either every goal is
 * updated or none is (the settings 「진도 다시 설정」 used to write goal by goal and could stop
 * half way). `reactivate` makes a finished goal active again. Errors are thrown to the caller.
 */
export async function saveGoalsProgress(
  userId: string,
  changes: ReadonlyArray<{ goalId: string; nextLessonIndex: number; reactivate?: boolean }>
): Promise<void> {
  if (changes.length === 0) return;
  const batch = writeBatch(db);
  const now = new Date().toISOString();
  for (const c of changes) {
    batch.update(doc(db, "users", userId, "goals", c.goalId), {
      nextLessonIndex: c.nextLessonIndex,
      ...(c.reactivate ? { status: "active" } : {}),
      updatedAt: now,
    });
  }
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/goals`);
  }
}

/**
 * PG-06: refresh only the seed-owned fields (tutorPrompt, lessons, seedVersion) of goal documents below the
 * app's seed version. `update` writes just those fields, so nextLessonIndex / lessonsPerCall / deadline / status
 * can never be rolled back by a stale read.
 */
export async function applyGoalSeedUpdates(
  userId: string,
  updates: ReadonlyArray<{ goalId: string; fields: Pick<GoalData, "tutorPrompt" | "lessons" | "seedVersion"> }>
): Promise<void> {
  if (updates.length === 0) return;
  const batch = writeBatch(db);
  for (const u of updates) {
    batch.update(doc(db, "users", userId, "goals", u.goalId), u.fields);
  }
  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/goals (seed)`);
  }
}

/** Existing goal documents must never be overwritten by default seed values. */
export function goalsToCreate(existingIds: Iterable<string>, goals: GoalData[]): GoalData[] {
  const have = new Set(existingIds);
  return goals.filter((g) => !have.has(g.id));
}

/**
 * Batch initialize default goals in Firestore for the first run.
 * Skips any goal id that already exists, so a later call cannot reset nextLessonIndex.
 */
export async function batchInitGoals(userId: string, goals: GoalData[]): Promise<void> {
  try {
    const goalsCol = collection(db, "users", userId, "goals");
    const snap = await getDocs(goalsCol);
    const toCreate = goalsToCreate(snap.docs.map((d) => d.id), goals);
    if (toCreate.length === 0) return;
    const batch = writeBatch(db);
    for (const g of toCreate) {
      const gRef = doc(db, "users", userId, "goals", g.id);
      batch.set(gRef, { ...g, updatedAt: new Date().toISOString() });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/goals (batch)`);
  }
}

// ----------------------------------------------------
// B-3 Call Session & Audio Recording Chunks Types & Helpers
// ----------------------------------------------------

export interface RecordingChunkMeta {
  index: number;
  path: string;
  storageUrl?: string;
  timestamp: string;
  uploaded: boolean;
  durationSeconds: number;
  sizeBytes?: number;
}

export interface SttPartialItem {
  minuteIndex: number;
  timeRange: string;
  transcript: string;
  timestamp: string;
  sourceChunkIndices: number[];
}

export interface SttFinalData {
  transcript: string;
  sourceStt: "sttFinal" | "sttPartial_fallback" | "liveTranscript_fallback" | "none";
  createdAt: string;
  engine: string;
  mode: string;
}

export interface ReviewMistakeItem {
  id?: string;
  myPhrase: string; // copied verbatim from recording transcript, never corrected
  naturalPhrase: string;
  reason: string;
  sourceStt: string;
  hidden?: boolean;
  /** true when primary review phrase could not be verified against the user transcript */
  unverified?: boolean;
}

export interface SessionReviewData {
  overallEvaluation: string;
  estimatedLevel: "IM2" | "IH" | "AL" | "Native" | "-";
  mistakes: ReviewMistakeItem[];
  extraMistakes?: ReviewMistakeItem[];
  extraMistakesStatus?: "ok" | "skipped" | "failed";
  extraMistakesError?: string;
  extraMistakesAttemptedAt?: string;
  keyExpressions: Array<{
    expression: string;
    situation: string;
    exampleSentence: string;
  }>;
  usedCorrectly: string[];
  repeatedMistakes: string[];
  usedCorrectlyItems?: Array<{ id: string; myPhrase: string; naturalPhrase: string; evidence?: string }>;
  repeatedItems?: Array<{ id: string; myPhrase: string; naturalPhrase: string }>;
  keepSyncText: string;
  generatedAt: string;
  lessonTitle?: string;
  /** false when saving this call's mistakes to the app's review list failed */
  mistakesSaved?: boolean;
  /** false when saving the review to the session document failed */
  reviewSaved?: boolean;
  /** false when nothing the learner said was recorded, so the lesson was not counted as done; QA는 기록하지 않음(undefined) */
  lessonAdvanced?: boolean;
  /** true when this call finished the track's last lesson (the goal became "done") */
  trackCompleted?: boolean;
  /** "short_call": the call was too short to count as the lesson done, so the lesson stayed the same (PG-02) */
  advanceSkippedReason?: "short_call";
  /** true when this review belongs to a QA test call (?qa=1) */
  qaCall?: boolean;
}

export interface SessionData {
  id: string;
  goalId: string;
  lessonIndex: number;
  startedAt: string;
  endedAt?: string;
  reviewedAt?: string;
  b5AppliedAt?: string;
  advancePending?: boolean;
  usageRecordedAt?: string;
  /** The final-transcription minutes of this call were added to usage (once per session, QZ-16). */
  sttUsageRecordedAt?: string;
  lastChunkAt?: string;
  lastTranscriptAt?: string;
  status: "in-progress" | "pending_review" | "done";
  liveTranscript: Array<{ role: "user" | "model"; text: string; timestamp?: number }>;
  recordingChunks: RecordingChunkMeta[];
  sttPartial: SttPartialItem[];
  sttFinal?: SttFinalData;
  review?: SessionReviewData;
  reviewTiming?: ReviewTiming;
  connectionPath?: "direct" | "proxy";
  directFailCount?: number;
  /** Due mistakes (ids) put into this call's prompt, so the review can grade them (X-10). */
  injectedMistakeIds?: string[];
  /** The in-call correction memo (what the tutor corrected during the call), passed to the review (X-10). */
  inCallMemo?: CallCorrection[];
  createdAt: string;
  updatedAt?: string;
  source?: "qa";
}

export type MistakeStage = 1 | 3 | 7 | 14;
export type MistakeStatus = "reviewing" | "graduated" | "deferred" | "on_hold";

export interface MistakeData {
  id?: string;
  createdAt: string;
  source: "call" | "keep_import" | "qa" | "transcript_analysis";
  sessionId?: string;
  goalId?: string;
  lessonIndex?: number;
  lessonTitle?: string;
  myPhrase: string;
  naturalPhrase: string;
  reason: string;
  sourceStt: string;
  meaningKo?: string; // Korean translation for B-6 Quiz flashcard
  stage: MistakeStage;
  status: MistakeStatus;
  nextReviewAt?: string; // YYYY-MM-DD
  nextReviewDate?: string; // backwards compatibility
  reopenCount?: number;
  lastFailedAt?: string; // YYYY-MM-DD (KST) of the last wrong quiz answer
  graduatedAt?: string;
  graduatedReason?: string;
  reopenedAt?: string;
  lastLessonAdvanceAt?: string;
  updatedAt?: string;
}

export interface QualityReportData {
  id?: string;
  sessionId: string;
  myPhrase: string;
  sourceStt: string;
  reportedAt: string;
  reason?: string;
}

/**
 * Initialize a new call session document when a call starts
 */
export async function createCallSession(
  userId: string,
  sessionId: string,
  data: {
    goalId: string;
    lessonIndex: number;
    connectionPath?: "direct" | "proxy";
    source?: "qa";
    injectedMistakeIds?: string[];
  }
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await setDoc(sessionRef, {
      goalId: data.goalId,
      lessonIndex: data.lessonIndex,
      startedAt: now,
      lastChunkAt: now,
      status: "in-progress",
      liveTranscript: [],
      recordingChunks: [],
      sttPartial: [],
      connectionPath: data.connectionPath || "direct",
      directFailCount: 0,
      createdAt: now,
      updatedAt: now,
      ...(data.source === "qa" ? { source: "qa" as const } : {}),
      ...(data.injectedMistakeIds && data.injectedMistakeIds.length > 0
        ? { injectedMistakeIds: data.injectedMistakeIds }
        : {}),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Append an audio recording chunk to session metadata and update lastChunkAt
 */
export async function appendSessionChunk(
  userId: string,
  sessionId: string,
  chunkMeta: RecordingChunkMeta
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      recordingChunks: arrayUnion(chunkMeta),
      lastChunkAt: now,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Append a 1-minute partial STT transcript to the session
 */
export async function appendSessionSttPartial(
  userId: string,
  sessionId: string,
  sttItem: SttPartialItem
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      sttPartial: arrayUnion(sttItem),
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Update the continuous live transcript in Firestore
 */
export async function updateSessionLiveTranscript(
  userId: string,
  sessionId: string,
  liveTranscript: Array<{ role: "user" | "model"; text: string; timestamp?: number }>
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      liveTranscript,
      lastTranscriptAt: now,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Close a call session when the user hangs up.
 * The call is left as "pending_review" until its review is saved (saveSessionReview marks it
 * "done"). If the app is closed while the review is being made, the call then shows up under
 * 「끝나지 않은 통화」 instead of silently staying "done" with no review and no saved mistakes.
 * `archive: true` (「보관만 하기」) marks it "done" without a review.
 */
export async function finalizeCallSession(
  userId: string,
  sessionId: string,
  data: {
    liveTranscript: Array<{ role: "user" | "model"; text: string; timestamp?: number }>;
    connectionPath?: "direct" | "proxy";
    directFailCount?: number;
    archive?: boolean;
    /** X-10: what the review needs to know about the call (omitted when empty). */
    injectedMistakeIds?: string[];
    inCallMemo?: CallCorrection[];
  }
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      status: data.archive ? "done" : "pending_review",
      endedAt: now,
      liveTranscript: data.liveTranscript,
      connectionPath: data.connectionPath || "direct",
      directFailCount: data.directFailCount ?? 0,
      ...(data.injectedMistakeIds && data.injectedMistakeIds.length > 0
        ? { injectedMistakeIds: data.injectedMistakeIds }
        : {}),
      ...(data.inCallMemo && data.inCallMemo.length > 0 ? { inCallMemo: data.inCallMemo } : {}),
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Find unfinished or interrupted sessions for the user (for "끝나지 않은 통화가 있어요. 복기할까요?")
 */
export async function getUnfinishedSessions(userId: string): Promise<SessionData[]> {
  const sessionsCol = collection(db, "users", userId, "sessions");
  try {
    // Filter on status only (works without a composite index), then sort here. The old
    // status + orderBy query needed an index this project does not define, so it always fell
    // back to reading every session.
    const snap = await getDocs(query(sessionsCol, where("status", "in", ["in-progress", "pending_review"])));
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<SessionData, "id">) }))
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
      .slice(0, 5);
  } catch (error) {
    console.warn("[db] Failed to load unfinished sessions:", error);
    return [];
  }
}

/**
 * Calls started at or after `sinceIso`, for the coach's "last 7 days" context (PG-11). One range filter on
 * `startedAt`, so no composite index; failure gives an empty list (the coach still answers from the rest).
 */
export async function getSessionsSince(userId: string, sinceIso: string): Promise<SessionData[]> {
  try {
    const snap = await getDocs(
      query(collection(db, "users", userId, "sessions"), where("startedAt", ">=", sinceIso), limit(30))
    );
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SessionData, "id">) }));
  } catch (error) {
    console.warn("[db] Failed to load recent sessions:", error);
    return [];
  }
}

/**
 * Mark an interrupted session as pending_review
 */
export async function markSessionPendingReview(userId: string, sessionId: string): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  try {
    await updateDoc(sessionRef, {
      status: "pending_review",
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Mark a recovered session as having had its call usage recorded so it is counted at most once
 */
export async function markSessionUsageRecorded(userId: string, sessionId: string): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      usageRecordedAt: now,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * The post-call review recorded this session's transcription minutes: a retried review must not add them again.
 * (Separate from `usageRecordedAt`, which marks the recovered call minutes of an interrupted call.)
 */
export async function markSessionSttUsageRecorded(userId: string, sessionId: string): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      sttUsageRecordedAt: now,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * B-4 Requirement 0: Firestore-based interrupted session watchdog.
 * If status is in-progress and lastChunkAt exceeds staleAfterMs (default 2 minutes),
 * automatically transitions status to pending_review.
 */
export async function checkAndMarkInterruptedSessions(
  userId: string,
  options?: { staleAfterMs?: number }
): Promise<SessionData[]> {
  const sessionsCol = collection(db, "users", userId, "sessions");
  const staleAfterMs = options?.staleAfterMs ?? DEFAULT_STALE_SESSION_MS;
  const now = Date.now();

  try {
    // Only unfinished calls (single-field filter: no composite index needed). Reading every
    // session, each with its transcript and chunk list, got slower with every call.
    const snap = await getDocs(query(sessionsCol, where("status", "in", ["in-progress", "pending_review"])));
    const sessions = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SessionData, "id">) }));
    const result: SessionData[] = [];

    for (const s of sessions) {
      if (s.status === "in-progress") {
        if (isInterruptedSession(s, now, staleAfterMs)) {
          const lastActivity = s.lastChunkAt || s.startedAt;
          const diffSec = lastActivity ? Math.round((now - new Date(lastActivity).getTime()) / 1000) : 0;
          console.log(`[Watchdog] Session ${s.id} in-progress (${diffSec}s ago, threshold ${staleAfterMs}ms). Marking as pending_review.`);
          await markSessionPendingReview(userId, s.id);
          s.status = "pending_review";
          result.push(s);
        }
      } else if (s.status === "pending_review") {
        result.push(s);
      }
    }

    return result.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  } catch (err) {
    console.warn("[Watchdog] Failed to check interrupted sessions in Firestore:", err);
    return [];
  }
}

/**
 * Get a specific session document by ID
 */
export async function getSessionById(userId: string, sessionId: string): Promise<SessionData | null> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  try {
    const snap = await getDoc(sessionRef);
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<SessionData, "id">) };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${userId}/sessions/${sessionId}`);
  }
}

/** Recent call sessions, newest first. Used to build lecture material from post-call reviews. */
export async function listRecentSessions(userId: string, limitCount = 30): Promise<SessionData[]> {
  const sessionsCol = collection(db, "users", userId, "sessions");
  try {
    const snap = await getDocs(query(sessionsCol, orderBy("startedAt", "desc"), limit(limitCount)));
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SessionData, "id">) }));
  } catch (error) {
    console.warn("[db] Failed to list recent sessions:", error);
    return [];
  }
}

/**
 * Build the Firestore update payload for saveSessionReview without overwriting endedAt.
 */
export function buildSaveSessionReviewPayload(
  review: SessionReviewData,
  sttFinal?: SttFinalData,
  now: string = new Date().toISOString()
): Record<string, any> {
  const cleanReview: SessionReviewData = { ...review };
  delete cleanReview.reviewSaved;
  const updatePayload: Record<string, any> = {
    review: cleanReview,
    status: "done",
    reviewedAt: now,
    updatedAt: now,
  };
  if (sttFinal) {
    updatePayload.sttFinal = sttFinal;
  }
  return updatePayload;
}

/**
 * Save review result & final STT transcript into the session document and mark status done
 */
export async function saveSessionReview(
  userId: string,
  sessionId: string,
  review: SessionReviewData,
  sttFinal?: SttFinalData
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    const updatePayload = buildSaveSessionReviewPayload(review, sttFinal, now);
    await updateDoc(sessionRef, updatePayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Save the finished final transcript on the session right after transcription, before the review
 * is generated, so a failed review request can be redone without transcribing the audio again.
 * Writes the same sttFinal field saveSessionReview later overwrites; status stays as it is.
 */
export async function saveSessionSttFinalDraft(
  userId: string,
  sessionId: string,
  sttFinal: SttFinalData
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  try {
    await updateDoc(sessionRef, { sttFinal, updatedAt: new Date().toISOString() });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Record when B-5 mistake outcomes (usedCorrectly/repeatedMistakes) were applied to this session
 * so retrying a failed review save does not re-apply them.
 */
export async function markSessionB5Applied(
  userId: string,
  sessionId: string,
  appliedAt: string = new Date().toISOString()
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      b5AppliedAt: appliedAt,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Set or clear advancePending on a session when post-review lesson advance fails or recovers.
 */
export async function setSessionAdvancePending(
  userId: string,
  sessionId: string,
  pending: boolean
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      advancePending: pending ? true : deleteField(),
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Update specific fields inside session.review without rewriting the full review or sttFinal.
 */
export async function updateSessionReviewFields(
  userId: string,
  sessionId: string,
  fields: { lessonAdvanced?: boolean; trackCompleted?: boolean }
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  const payload: Record<string, any> = { updatedAt: now };
  if (fields.lessonAdvanced !== undefined) {
    payload["review.lessonAdvanced"] = fields.lessonAdvanced;
  }
  if (fields.trackCompleted !== undefined) {
    payload["review.trackCompleted"] = fields.trackCompleted;
  }
  try {
    await updateDoc(sessionRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Persist post-call review step timing metadata on the session document without changing status.
 */
export async function saveReviewTiming(
  userId: string,
  sessionId: string,
  timing: ReviewTiming
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const now = new Date().toISOString();
  try {
    await updateDoc(sessionRef, {
      reviewTiming: timing,
      updatedAt: now,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/sessions/${sessionId}`);
  }
}

/**
 * Return today's date formatted as YYYY-MM-DD in KST (UTC+9)
 */
export function getKSTToday(): string {
  return kstDateStr(Date.now());
}

/**
 * Return tomorrow's date formatted as YYYY-MM-DD in KST (UTC+9)
 */
export function getKSTTomorrow(): string {
  return addKSTDays(1);
}

/**
 * Add N days to today (or baseDate YYYY-MM-DD) in KST
 */
export function addKSTDays(days: number, baseDateStr?: string): string {
  let base: Date;
  if (baseDateStr && /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr)) {
    const [y, m, d] = baseDateStr.split("-").map(Number);
    base = new Date(Date.UTC(y, m - 1, d));
  } else {
    base = new Date(Date.now() + 9 * 3600000);
  }
  base.setUTCDate(base.getUTCDate() + days);
  const Y = base.getUTCFullYear();
  const M = String(base.getUTCMonth() + 1).padStart(2, "0");
  const D = String(base.getUTCDate()).padStart(2, "0");
  return `${Y}-${M}-${D}`;
}

/**
 * Save newly extracted mistakes to the mistakes collection
 * B-5: stage 1일, status reviewing, nextReviewAt=내일(YYYY-MM-DD)로 시작
 */
export async function saveCallMistakes(
  userId: string,
  mistakes: MistakeData[]
): Promise<string[]> {
  const mistakesCol = collection(db, "users", userId, "mistakes");
  const createdIds: string[] = [];
  const tomorrow = getKSTTomorrow();

  try {
    // One batch so a mid-loop failure cannot leave only some of the review items saved.
    const batch = writeBatch(db);
    for (const m of mistakes) {
      const newDoc = m.id ? doc(mistakesCol, m.id) : doc(mistakesCol);
      const nextReviewAt = m.nextReviewAt || m.nextReviewDate || tomorrow;
      const payload: Record<string, unknown> = {
        ...m,
        id: newDoc.id,
        stage: m.stage || 1,
        status: m.status || "reviewing",
        nextReviewAt,
        nextReviewDate: nextReviewAt,
        source: m.source || "call",
        createdAt: m.createdAt || new Date().toISOString(),
      };
      for (const key of Object.keys(payload)) {
        if (payload[key] === undefined) delete payload[key];
      }
      batch.set(newDoc, payload);
      createdIds.push(newDoc.id);
    }
    if (createdIds.length > 0) await batch.commit();
    return createdIds;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/mistakes`);
  }
}

/**
 * Get all existing mistakes for a user
 */
export async function getUserMistakes(userId: string): Promise<MistakeData[]> {
  const mistakesCol = collection(db, "users", userId, "mistakes");
  try {
    const snap = await getDocs(mistakesCol);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MistakeData, "id">) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `users/${userId}/mistakes`);
  }
}

/**
 * Read one mistake, run it through the single transition table (`applyMistakeOutcome`), and
 * write the result. Quiz, lecture, and call review all use this so the rules live in one place.
 * Throws when the document is missing or the write fails (callers decide how to surface that).
 */
export async function applyMistakeOutcomeToDoc(
  userId: string,
  mistakeId: string,
  event: MistakeEvent
): Promise<MistakeOutcome> {
  const mistakeRef = doc(db, "users", userId, "mistakes", mistakeId);
  const snap = await getDoc(mistakeRef);
  if (!snap.exists()) {
    throw new Error(`Mistake ${mistakeId} not found`);
  }
  const outcome = applyMistakeOutcome(snap.data() as MistakeData, event, getKSTToday());
  if (outcome.changed) {
    await updateDoc(mistakeRef, outcome.patch as Record<string, unknown>);
  }
  return outcome;
}

/**
 * B-5 Requirement 2: 아침 강의를 "들었다"는 신호로 단계 진행 (`lesson_complete`).
 * reviewing이면 1→3→7→14일로 올리고, 14일에서는 status=deferred(보류).
 */
export async function advanceMistakeAfterLesson(
  userId: string,
  mistakeId: string
): Promise<{ prevStage: number; nextStage: number; nextStatus: MistakeStatus; nextReviewAt: string }> {
  const outcome = await applyMistakeOutcomeToDoc(userId, mistakeId, "lesson_complete");
  return {
    prevStage: outcome.prevStage,
    nextStage: outcome.stage,
    nextStatus: outcome.status,
    nextReviewAt: outcome.nextReviewAt,
  };
}

/**
 * B-6 퀴즈 결과 반영: 통과는 한 단계 승급(14일 단계 통과 때만 졸업), 오답은 1일차·내일로 되돌림.
 */
export async function recordQuizOutcome(
  userId: string,
  mistakeId: string,
  passed: boolean
): Promise<MistakeOutcome> {
  return applyMistakeOutcomeToDoc(userId, mistakeId, passed ? "quiz_pass" : "quiz_fail");
}

/**
 * B-5 Requirement 3: 복기 결과 반영
 * - usedCorrectly[] (전사 근거가 확인된 id): `call_used_correctly`로 한 단계 승급, 14일 단계에서만 졸업
 * - repeatedMistakes[] (또는 reviewing 풀과 중복 병합된 id): `call_repeated`로 1일차·내일부터 다시 복습
 */
export async function applyCallMistakeUpdates(
  userId: string,
  usedCorrectlyIds: string[] = [],
  repeatedMistakesIds: string[] = []
): Promise<{ graduatedCount: number; reopenedCount: number; promotedCount: number }> {
  let graduatedCount = 0;
  let reopenedCount = 0;
  let promotedCount = 0;

  for (const id of usedCorrectlyIds) {
    if (!id || typeof id !== "string") continue;
    try {
      const outcome = await applyMistakeOutcomeToDoc(userId, id, "call_used_correctly");
      if (!outcome.changed) continue;
      if (outcome.status === "graduated") graduatedCount++;
      else promotedCount++;
    } catch (err) {
      console.warn(`[db] Could not promote mistake ${id}:`, err);
    }
  }

  for (const id of repeatedMistakesIds) {
    if (!id || typeof id !== "string") continue;
    try {
      const outcome = await applyMistakeOutcomeToDoc(userId, id, "call_repeated");
      if (outcome.changed) reopenedCount++;
    } catch (err) {
      console.warn(`[db] Could not reopen repeated mistake ${id}:`, err);
    }
  }

  return { graduatedCount, reopenedCount, promotedCount };
}

/**
 * B-5 Requirement 5: 오늘 복습 대상 조회
 * - status=reviewing 이고 nextReviewAt ≤ today 인 것 + status=deferred 인 것
 * - deferred는 목록 맨 앞
 */
export async function getDueMistakes(
  userId: string,
  todayStr: string = getKSTToday()
): Promise<MistakeData[]> {
  try {
    const all = await getUserMistakes(userId);
    return selectDueMistakes(all, todayStr);
  } catch (error) {
    console.warn("[db] Failed to get due mistakes:", error);
    return [];
  }
}

/**
 * Save quality report when user clicks "이건 내가 한 말이 아니에요"
 */
export async function createQualityReport(
  userId: string,
  report: QualityReportData
): Promise<string> {
  const col = collection(db, "users", userId, "qualityReports");
  const newDoc = doc(col);
  try {
    await setDoc(newDoc, {
      ...report,
      id: newDoc.id,
      reportedAt: report.reportedAt || new Date().toISOString(),
    });
    return newDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/qualityReports`);
  }
}

/**
 * B-6 Quiz Attempt record model
 */
export interface QuizAttemptData {
  id?: string;
  mistakeId: string;
  mode: "speak" | "type";
  answer: string;
  passed: boolean;
  feedback: string;
  createdAt: string;
}

/**
 * Save or update mistake's meaningKo field for reuse across quiz sessions
 */
export async function updateMistakeMeaningKo(
  userId: string,
  mistakeId: string,
  meaningKo: string
): Promise<void> {
  const mRef = doc(db, "users", userId, "mistakes", mistakeId);
  try {
    await updateDoc(mRef, { meaningKo, updatedAt: new Date().toISOString() });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/mistakes/${mistakeId}`);
  }
}

/**
 * Save quiz attempt record to users/{uid}/quizAttempts
 */
export async function saveQuizAttempt(
  userId: string,
  attempt: QuizAttemptData
): Promise<string> {
  const col = collection(db, "users", userId, "quizAttempts");
  const newDoc = doc(col);
  try {
    await setDoc(newDoc, {
      ...attempt,
      id: newDoc.id,
      createdAt: attempt.createdAt || new Date().toISOString(),
    });
    return newDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/quizAttempts`);
  }
}

// ----------------------------------------------------
// B-9 & B-11 Plan & Coach Firestore Helpers
// ----------------------------------------------------

/**
 * Fetch users/{uid}/plan
 */
export async function getUserPlan(userId: string): Promise<UserPlanData | null> {
  const planRef = doc(db, "users", userId, "plan", "default");
  try {
    const snap = await getDoc(planRef);
    if (!snap.exists()) return null;
    return snap.data() as UserPlanData;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `users/${userId}/plan/default`);
  }
}

/**
 * Save users/{uid}/plan
 */
export async function saveUserPlan(userId: string, plan: UserPlanData): Promise<void> {
  const planRef = doc(db, "users", userId, "plan", "default");
  try {
    await setDoc(planRef, {
      ...plan,
      updatedAt: new Date().toISOString(),
    }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/plan/default`);
  }
}

/**
 * Initialize users/{uid}/plan with default WEEKLY_ROUTINE if missing
 */
export async function initUserPlanIfMissing(userId: string): Promise<UserPlanData> {
  const existing = await getUserPlan(userId);
  if (existing) return existing;

  const defaultPlan: UserPlanData = {
    weeklyPattern: { ...DEFAULT_WEEKLY_PATTERN },
    minutesPerDay: 25,
    updatedAt: new Date().toISOString(),
  };

  await saveUserPlan(userId, defaultPlan);
  return defaultPlan;
}

/**
 * Fetch all planChanges for a user, ordered by creation time descending
 */
export async function getPlanChanges(userId: string): Promise<PlanChangeData[]> {
  const colRef = collection(db, "users", userId, "planChanges");
  try {
    const q = query(colRef, orderBy("at", "desc"), limit(30));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<PlanChangeData, "id">) }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `users/${userId}/planChanges`);
  }
}

/**
 * Create a new planChange proposal
 */
export async function createPlanChange(
  userId: string,
  change: Omit<PlanChangeData, "id">
): Promise<string> {
  const colRef = collection(db, "users", userId, "planChanges");
  const newDoc = doc(colRef);
  try {
    await setDoc(newDoc, {
      ...change,
      id: newDoc.id,
      at: change.at || new Date().toISOString(),
    });
    return newDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/planChanges`);
  }
}

/**
 * Apply an approved plan change to user plan and/or goals.
 *
 * PG-12: one Firestore transaction reads the change, the plan and the goals it touches, checks
 * that it is still "proposed", writes the goal / plan updates and marks it "approved". Two tabs
 * approving at once: the second one sees "approved" (the transaction retries) and stops, so the
 * change is applied once and "before" is never overwritten with already-applied values. A failed
 * goal/plan write fails the whole approval; the error goes to the caller (no `.catch(() => {})`).
 */
export async function applyPlanChange(userId: string, changeId: string): Promise<void> {
  const changeRef = doc(db, "users", userId, "planChanges", changeId);
  const planRef = doc(db, "users", userId, "plan", "default");
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(changeRef);
    if (!snap.exists()) throw new Error("계획 변경 요청을 찾을 수 없습니다.");
    const data = snap.data() as PlanChangeData;
    if (data.qaPreview) {
      throw new Error(QA_PREVIEW_APPLY_REPLY);
    }

    // All reads come before any write (a Firestore transaction rule).
    const goalIds = referencedGoalIds(data.after);
    const goalSnaps = await Promise.all(goalIds.map((id) => tx.get(doc(db, "users", userId, "goals", id))));
    const planSnap = await tx.get(planRef);
    const goalsNow = goalSnaps
      .filter((g) => g.exists())
      .map((g) => ({ id: g.id, ...(g.data() as Omit<GoalData, "id">) }));
    const currentPlan = planSnap.exists()
      ? (planSnap.data() as UserPlanData)
      : { weeklyPattern: { ...DEFAULT_WEEKLY_PATTERN }, minutesPerDay: 25, updatedAt: new Date().toISOString() };

    const outcome = planApplyOutcome({
      change: data,
      goalsNow,
      currentPlan,
      qaPreviewMessage: QA_PREVIEW_APPLY_REPLY,
    });

    const nowIso = new Date().toISOString();
    if (outcome.plan) {
      tx.set(planRef, { ...outcome.plan, updatedAt: nowIso }, { merge: true });
    }
    for (const g of outcome.goals) {
      tx.update(doc(db, "users", userId, "goals", g.goalId), { ...g.updates, updatedAt: nowIso });
    }
    tx.update(changeRef, {
      status: "approved",
      appliedAt: nowIso,
      before: outcome.before, // recorded now, from live data, for exactly what this change touches
      after: outcome.after, // what was actually applied (revert restores exactly these fields)
    });
  });
}

/**
 * Revert an approved plan change back to its before state.
 * PG-12: same transaction pattern as applyPlanChange: the "approved" check, the goal / plan
 * restore and the "reverted" status are one atomic step, and errors reach the caller.
 */
export async function revertPlanChange(userId: string, changeId: string): Promise<void> {
  const changeRef = doc(db, "users", userId, "planChanges", changeId);
  const planRef = doc(db, "users", userId, "plan", "default");
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(changeRef);
    if (!snap.exists()) throw new Error("계획 변경 요청을 찾을 수 없습니다.");
    const data = snap.data() as PlanChangeData;

    const goalIds = Object.keys(data.after?.goals || {});
    const goalSnaps = await Promise.all(goalIds.map((id) => tx.get(doc(db, "users", userId, "goals", id))));
    const planSnap = await tx.get(planRef);
    const currentPlan = planSnap.exists()
      ? (planSnap.data() as UserPlanData)
      : { weeklyPattern: { ...DEFAULT_WEEKLY_PATTERN }, minutesPerDay: 25, updatedAt: new Date().toISOString() };

    const outcome = planRevertOutcome({
      change: data,
      currentPlan,
      defaultPattern: DEFAULT_WEEKLY_PATTERN,
      existingGoalIds: new Set(goalSnaps.filter((g) => g.exists()).map((g) => g.id)),
    });

    const nowIso = new Date().toISOString();
    if (outcome.plan) {
      tx.set(planRef, { ...outcome.plan, updatedAt: nowIso }, { merge: true });
    }
    for (const g of outcome.goals) {
      tx.update(doc(db, "users", userId, "goals", g.goalId), {
        ...g.updates,
        ...(g.deleteDeadline ? { deadline: deleteField() } : {}),
        updatedAt: nowIso,
      });
    }
    tx.update(changeRef, {
      status: "reverted",
      revertedAt: nowIso,
    });
  });
}

/**
 * Reject a proposed plan change
 */
export async function rejectPlanChange(userId: string, changeId: string): Promise<void> {
  const changeRef = doc(db, "users", userId, "planChanges", changeId);
  await updateDoc(changeRef, {
    status: "rejected",
    rejectedAt: new Date().toISOString(),
  });
}

/**
 * Fetch coachMemory for user
 */
export async function getCoachMemory(userId: string): Promise<CoachMemoryData> {
  const memRef = doc(db, "users", userId, "coachMemory", "default");
  try {
    const snap = await getDoc(memRef);
    if (!snap.exists()) {
      return {
        constraints: [],
        preferences: [],
        weakPoints: [],
        updatedAt: new Date().toISOString(),
      };
    }
    const d = snap.data() as any;
    return {
      constraints: Array.isArray(d.constraints) ? d.constraints : [],
      preferences: Array.isArray(d.preferences) ? d.preferences : [],
      weakPoints: Array.isArray(d.weakPoints) ? d.weakPoints : [],
      updatedAt: d.updatedAt || new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `users/${userId}/coachMemory/default`);
  }
}

/**
 * Save or update coachMemory for user
 */
export async function saveCoachMemory(
  userId: string,
  memory: Partial<CoachMemoryData>
): Promise<void> {
  const memRef = doc(db, "users", userId, "coachMemory", "default");
  try {
    await setDoc(memRef, {
      ...memory,
      updatedAt: new Date().toISOString(),
    }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/coachMemory/default`);
  }
}

/**
 * Remove an item from coachMemory
 */
export async function removeCoachMemoryItem(
  userId: string,
  category: "constraints" | "preferences" | "weakPoints",
  itemText: string
): Promise<void> {
  const current = await getCoachMemory(userId);
  const updatedList = (current[category] || []).filter((i) => i !== itemText);
  await saveCoachMemory(userId, { [category]: updatedList });
}

/**
 * Fetch coachMessages for user
 */
export async function getCoachMessages(userId: string): Promise<CoachMessageData[]> {
  const colRef = collection(db, "users", userId, "coachMessages");
  try {
    // The latest 50, shown oldest first. (Asking for the first 50 in ascending order returned the
    // oldest 50 forever, so new messages stopped appearing once the chat passed 50.)
    const q = query(colRef, orderBy("at", "desc"), limit(50));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CoachMessageData, "id">) })).reverse();
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, `users/${userId}/coachMessages`);
  }
}

/**
 * Save coach message
 */
export async function saveCoachMessage(
  userId: string,
  msg: Omit<CoachMessageData, "id">
): Promise<string> {
  const colRef = collection(db, "users", userId, "coachMessages");
  const newDoc = doc(colRef);
  try {
    await setDoc(newDoc, {
      ...msg,
      id: newDoc.id,
      at: msg.at || new Date().toISOString(),
    });
    return newDoc.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/coachMessages`);
  }
}

/**
 * User Settings (coachNudges)
 */
export async function getUserSettings(userId: string): Promise<UserSettingsData> {
  const sRef = doc(db, "users", userId, "settings", "general");
  try {
    const snap = await getDoc(sRef);
    if (!snap.exists()) {
      return { coachNudges: ["weekly", "absence2d"], voiceName: DEFAULT_VOICE };
    }
    const d = snap.data() as any;
    return {
      coachNudges: Array.isArray(d.coachNudges) ? d.coachNudges : ["weekly", "absence2d"],
      voiceName: normalizeVoiceName(d.voiceName),
      updatedAt: d.updatedAt,
    };
  } catch {
    return { coachNudges: ["weekly", "absence2d"], voiceName: DEFAULT_VOICE };
  }
}

export async function saveUserSettings(
  userId: string,
  settings: Partial<UserSettingsData>
): Promise<void> {
  const sRef = doc(db, "users", userId, "settings", "general");
  try {
    await setDoc(sRef, {
      ...settings,
      updatedAt: new Date().toISOString(),
    }, { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/settings/general`);
  }
}

/**
 * 완료한 날만 nextLessonIndex += lessonsPerCall (기본 1, 마지막 과는 건너뛰지 않음).
 * 마지막 과를 마치면 존재하지 않는 last+1 대신 status "done"으로 전이하고 "completed"를 돌려준다(PG-01).
 */
export async function advanceGoalAfterCompletedCall(
  userId: string,
  goalId: string,
  completedLessonIndex: number
): Promise<"advanced" | "completed" | "noop"> {
  // Never move backwards: reviewing an older unfinished call (e.g. lesson 3 after lesson 4 was
  // already done) must not reset progress.
  const snap = await getDoc(doc(db, "users", userId, "goals", goalId));
  const data = snap.exists() ? (snap.data() as GoalData) : undefined;
  const currentNext = data ? Number(data.nextLessonIndex) || 0 : 0;
  const advance = goalAdvanceAfterCompletedCall({
    completedLessonIndex,
    currentNext,
    lessonsPerCall: data?.lessonsPerCall,
    lastLesson: lastLessonIndex(data?.lessons),
    status: data?.status,
  });
  if (advance === null) return "noop";
  if (!advance.completed) {
    await updateGoalProgress(userId, goalId, advance.nextLessonIndex);
    return "advanced";
  }
  try {
    await updateDoc(doc(db, "users", userId, "goals", goalId), {
      nextLessonIndex: advance.nextLessonIndex,
      status: "done",
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/goals/${goalId}`);
  }
  return "completed";
}

/**
 * 「1과부터 다시 시작」: a finished track goes back to its first lesson and becomes active again.
 *
 * This is the one deliberate exception to "progress never moves backwards" (lessonPace.ts): it
 * runs only from the learner's explicit button press on the home 「트랙 완료」 card, never from a
 * review, the coach or any automatic path.
 */
export async function restartGoalTrack(userId: string, goalId: string): Promise<number> {
  const goalRef = doc(db, "users", userId, "goals", goalId);
  const snap = await getDoc(goalRef);
  if (!snap.exists()) throw new Error("트랙을 찾을 수 없어요.");
  const first = firstLessonIndex((snap.data() as GoalData).lessons) ?? 1;
  try {
    await updateDoc(goalRef, {
      nextLessonIndex: first,
      status: "active",
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${userId}/goals/${goalId}`);
  }
  return first;
}

/**
 * Delete mistakes an earlier, unfinished review run already saved for this call, so running the
 * review again replaces them instead of adding duplicates. Returns how many were removed.
 */
export async function deleteCallMistakesForSession(userId: string, sessionId: string): Promise<number> {
  const snap = await getDocs(
    query(collection(db, "users", userId, "mistakes"), where("sessionId", "==", sessionId))
  );
  const batch = writeBatch(db);
  let n = 0;
  for (const d of snap.docs) {
    const src = (d.data() as MistakeData).source;
    if (src === "call" || src === "qa" || src === "transcript_analysis") {
      batch.delete(d.ref);
      n++;
    }
  }
  if (n > 0) await batch.commit();
  return n;
}

/**
 * Persist supplemental transcript-analysis mistakes onto an already-reviewed session.
 */
export async function updateSessionExtraMistakes(
  userId: string,
  sessionId: string,
  extraMistakes: ReviewMistakeItem[],
  extraMistakesStatus: "ok" | "skipped" | "failed"
): Promise<void> {
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  await updateDoc(sessionRef, {
    "review.extraMistakes": extraMistakes,
    "review.extraMistakesStatus": extraMistakesStatus,
    "review.extraMistakesAttemptedAt": new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 「이건 내가 한 말이 아니에요」: remove the misheard mistake from the review list (so it never
 * reaches quiz / lecture) and remember it as hidden in the session's saved review.
 */
export async function hideReportedMistake(
  userId: string,
  sessionId: string,
  index: number,
  myPhrase: string,
  mistakeId?: string
): Promise<void> {
  // 1. The saved mistake document
  if (mistakeId) {
    await deleteDoc(doc(db, "users", userId, "mistakes", mistakeId));
  } else {
    // Reviews saved before mistake ids were recorded: match by call + phrase
    const snap = await getDocs(
      query(collection(db, "users", userId, "mistakes"), where("sessionId", "==", sessionId))
    );
    const hit = snap.docs.find((d) => (d.data() as MistakeData).myPhrase === myPhrase);
    if (hit) await deleteDoc(hit.ref);
  }

  // 2. The session's review, so reopening it keeps the item hidden
  const sessionRef = doc(db, "users", userId, "sessions", sessionId);
  const sSnap = await getDoc(sessionRef);
  const review = sSnap.exists() ? (sSnap.data() as SessionData).review : undefined;
  if (!review) return;

  const patch: Record<string, any> = {};
  if (review.mistakes?.[index]) {
    const target = review.mistakes[index];
    const matchesTarget =
      (mistakeId && target.id === mistakeId) || target.myPhrase === myPhrase || !myPhrase;
    if (matchesTarget) {
      patch["review.mistakes"] = review.mistakes.map((m, i) => (i === index ? { ...m, hidden: true } : m));
    }
  }
  if (Array.isArray(review.extraMistakes)) {
    let extraChanged = false;
    const nextExtras = review.extraMistakes.map((m) => {
      const matchById = Boolean(mistakeId && m.id && m.id === mistakeId);
      const matchByPhrase = Boolean(myPhrase && m.myPhrase === myPhrase);
      if (matchById || matchByPhrase) {
        extraChanged = true;
        return { ...m, hidden: true };
      }
      return m;
    });
    if (extraChanged) {
      patch["review.extraMistakes"] = nextExtras;
    }
  }
  if (Object.keys(patch).length > 0) {
    patch.updatedAt = new Date().toISOString();
    await updateDoc(sessionRef, patch);
  }
}

// ---- Gemini key fallback (deployed server has no key from AI Studio Secrets) ----
// Stored only in the user's own Firestore doc; the server reads it with the user's ID token.

export async function saveUserGeminiKey(userId: string, apiKey: string): Promise<void> {
  await setDoc(doc(db, "users", userId, "private", "gemini"), {
    apiKey: apiKey.trim(),
    updatedAt: new Date().toISOString(),
  });
}

export async function deleteUserGeminiKey(userId: string): Promise<void> {
  await deleteDoc(doc(db, "users", userId, "private", "gemini"));
}

/** Returns the last 4 characters of the saved key, or null when none is saved. */
export async function getUserGeminiKeyHint(userId: string): Promise<string | null> {
  const snap = await getDoc(doc(db, "users", userId, "private", "gemini"));
  const key = snap.exists() ? String(snap.data()?.apiKey || "") : "";
  return key ? key.slice(-4) : null;
}
