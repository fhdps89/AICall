/**
 * B-8 Grok Bot feed client: secret lives in users/{uid}.feedSecret (UserProfileData).
 * syncFeed() pushes secret + today's candidates to the server so the feed URL works without login.
 */
import {
  getUserProfile,
  saveUserProfile,
  getUserMistakes,
  getKSTToday,
  getUserGoals,
  getUserPlan,
  type MistakeData,
} from "../firebase/db";
import { pickNextLesson, type NextLesson } from "../../data/nextLesson";
import { authJson } from "../api/authFetch";
import { applyDeliveredLectures, pickLectureMistakes } from "../lecture/lectureService";
import { selectDueMistakes } from "../mistakes/mistakeLoadState";
import { createFeedSyncGate, type FeedSyncOptions } from "./feedSyncGate";
export { isAfterFeedDeliveryCutoffKst } from "./feedCutoff";

export function generateFeedSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function ensureFeedSecret(uid: string): Promise<string> {
  const profile = await getUserProfile(uid);
  const existing = profile?.feedSecret;
  if (existing && /^[A-Za-z0-9_-]{24,128}$/.test(existing)) return existing;
  const secret = generateFeedSecret();
  await saveUserProfile(uid, { feedSecret: secret });
  return secret;
}

/** The server could not confirm that the previous feed secret was deleted, so the rotation is not final. */
export class FeedRotationIncompleteError extends Error {
  constructor() {
    super("이전 비밀키를 서버에서 지우지 못했어요. 기존 키는 그대로 유지돼요. 잠시 뒤 다시 시도해 주세요.");
    this.name = "FeedRotationIncompleteError";
  }
}

export interface SyncFeedDeps {
  ensureFeedSecret: (uid: string) => Promise<string>;
  getUserMistakes: (uid: string) => Promise<MistakeData[]>;
  pickLectureMistakes: (
    uid: string,
    today?: string,
    nowIso?: string,
    pre?: { all: MistakeData[] }
  ) => Promise<{ newMistakes: unknown[]; reviewMistakes: unknown[] }>;
  authJson: (path: string, body: unknown) => Promise<unknown>;
  today: () => string;
  /** X-07: promote review items of lectures the server reports as delivered to Telegram. Optional (tests, older callers). */
  applyDelivered?: (uid: string, delivered: unknown) => Promise<unknown>;
  /** X-12: the lesson the next morning lecture can preview (goalId, lessonIndex, title). Optional; a failure never fails the sync. */
  getNextLesson?: (uid: string) => Promise<NextLesson | null>;
}

/** The next lesson for the feed sync, read from the learner's goals and weekly plan (KST days: the lecture is KST). */
async function readNextLesson(uid: string): Promise<NextLesson | null> {
  const [goals, plan] = await Promise.all([getUserGoals(uid), getUserPlan(uid)]);
  const kstHour = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
  return pickNextLesson(goals, plan?.weeklyPattern, getKSTToday(), kstHour);
}

export async function syncFeedWith(
  deps: SyncFeedDeps,
  uid: string,
  secretOverride?: string,
  previousSecret?: string,
  opts: { autoRegenerate?: boolean; mistakes?: MistakeData[]; requireDeletedPrevious?: boolean } = {}
): Promise<string> {
  const secret = secretOverride || (await deps.ensureFeedSecret(uid));
  const all = opts.mistakes ?? (await deps.getUserMistakes(uid));
  const today = deps.today();
  const picked = await deps.pickLectureMistakes(uid, today, undefined, { all });
  const due = selectDueMistakes(all, today);
  const nextLesson = deps.getNextLesson ? await deps.getNextLesson(uid).catch(() => null) : null;
  const res = (await deps.authJson("/api/feed/sync", {
    secret,
    previousSecret,
    quizCount: Math.min(due.length, 10),
    autoRegenerate: opts.autoRegenerate !== false,
    ...(nextLesson ? { nextLesson } : {}),
    ...picked,
  })) as { deletedPrevious?: boolean; delivered?: unknown } | undefined;
  if (deps.applyDelivered && Array.isArray(res?.delivered) && res.delivered.length > 0) {
    // A failed promotion must never fail the sync (the secret rotation depends on it); the next sync tries again.
    try {
      await deps.applyDelivered(uid, res.delivered);
    } catch (err) {
      console.warn("[feed] delivered apply failed:", err);
    }
  }
  if (opts.requireDeletedPrevious && res?.deletedPrevious !== true) {
    throw new FeedRotationIncompleteError();
  }
  return secret;
}

export async function syncFeed(
  uid: string,
  secretOverride?: string,
  previousSecret?: string,
  opts: { autoRegenerate?: boolean; mistakes?: MistakeData[]; requireDeletedPrevious?: boolean } = {}
): Promise<string> {
  return syncFeedWith(
    {
      ensureFeedSecret,
      getUserMistakes,
      pickLectureMistakes,
      authJson,
      today: getKSTToday,
      applyDelivered: applyDeliveredLectures,
      getNextLesson: readNextLesson,
    },
    uid,
    secretOverride,
    previousSecret,
    opts
  );
}

const defaultFeedSyncGate = createFeedSyncGate<string>({
  run: (u, opts) =>
    syncFeed(u, opts.secretOverride, opts.previousSecret, {
      mistakes: opts.mistakes,
      autoRegenerate: opts.autoRegenerate,
      requireDeletedPrevious: opts.requireDeletedPrevious,
    }),
  now: () => Date.now(),
  today: getKSTToday,
});

export function syncFeedFromHome(uid: string, mistakes?: MistakeData[]): Promise<void> {
  return defaultFeedSyncGate.fromHome(uid, mistakes);
}

export function syncFeedNow(uid: string, opts?: FeedSyncOptions): Promise<string> {
  return defaultFeedSyncGate.explicit(uid, opts);
}

export function invalidateHomeFeedSync(uid: string): void {
  defaultFeedSyncGate.invalidate(uid);
}

export interface RotateFeedSecretDeps {
  getProfileSecret: (uid: string) => Promise<string | undefined>;
  generateSecret: () => string;
  /** Resolves only when the server confirmed the previous secret's backup is deleted; rejects otherwise. */
  syncNow: (uid: string, opts: FeedSyncOptions) => Promise<string>;
  saveProfileSecret: (uid: string, secret: string) => Promise<void>;
}

/**
 * 설정에서 비밀키 새로 바꾸기, two steps (DL-04, X-13): 1) the server writes the new secret's backup and deletes the
 * old one; 2) only after it confirmed that, users/{uid}.feedSecret changes. If step 1 fails the profile keeps
 * the old secret (the URL the user has keeps working) and the call throws, so the user can retry. The best-effort
 * re-sync afterwards puts the server back on the old secret and asks it to drop the half-made new backup.
 */
export async function rotateFeedSecretWith(deps: RotateFeedSecretDeps, uid: string): Promise<string> {
  const previous = await deps.getProfileSecret(uid);
  const secret = deps.generateSecret();
  try {
    await deps.syncNow(uid, { secretOverride: secret, previousSecret: previous, requireDeletedPrevious: true });
  } catch (err) {
    if (previous) {
      await deps.syncNow(uid, { secretOverride: previous, previousSecret: secret }).catch(() => {});
    }
    throw err;
  }
  await deps.saveProfileSecret(uid, secret);
  return secret;
}

export async function rotateFeedSecret(uid: string): Promise<string> {
  return rotateFeedSecretWith(
    {
      getProfileSecret: async (u) => (await getUserProfile(u))?.feedSecret,
      generateSecret: generateFeedSecret,
      syncNow: (u, opts) => syncFeedNow(u, opts),
      saveProfileSecret: (u, secret) => saveUserProfile(u, { feedSecret: secret }).then(() => undefined),
    },
    uid
  );
}

export function feedUrls(secret: string) {
  const origin = window.location.origin;
  return {
    page: `${origin}/feed/${secret}/today`,
    json: `${origin}/feed/${secret}/today.json`,
  };
}

export function grokBotInstruction(pageUrl: string): string {
  // DL-14: no fixed clock times. The box and the bot decide when to look; the page tells which state the lecture is in.
  return `매일 아침 ${pageUrl} 를 열어서 오늘 강의가 준비됐는지 확인해 줘. 준비 완료면 제목, 코치 한마디, 강의 재생 링크를 텔레그램으로 나에게 알려줘. 아직 생성 중이면 조금 뒤에 다시 확인해줘. 이미 알려준 강의는 다시 보내지 말고, 할 게 없다고 나오면 "오늘은 강의 없음"이라고만 알려줘.`;
}
