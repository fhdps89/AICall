import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { GoalData, MistakeData, SessionReviewData, SttFinalData, UserProfileData } from "../src/services/firebase/db.ts";
import { DEFAULT_GOALS, GOAL_SEED_VERSION, WEEKLY_ROUTINE, routineForDay } from "../src/data/defaultGoals.ts";
import { DEFAULT_PROMPT_PLACEHOLDERS } from "../src/data/promptCustomizer.ts";
import { loadProfileAndGoals, planGoalSeedUpdates, type GoalSeedUpdate } from "../src/services/session/bootLoad.ts";
import { DEFAULT_TIME_ZONE, normalizeTimeZone, zonedDateKey, zonedWeekdayIndex } from "../src/data/timeZone.ts";
import { kstDateKey, loadDailyOverride, saveDailyOverride, type DailyOverrideStorage } from "../src/ui/home/dailyTrackOverride.ts";
import { kstTodayStr, kstWeekdayKey, nextLessonDate } from "../src/data/progressAdjust.ts";
import { allowsAustralianAccent, buildTodayLessonSystemPrompt } from "../src/data/lessonPromptBuilder.ts";
import {
  buildWeakPointLines,
  effectiveWeakPoints,
  manualWeakPointsToSave,
  weakPointFieldForGoal,
  withCoachWeakPoints,
} from "../src/data/weakPoints.ts";
import { placeholdersFromProfile } from "../src/data/promptCustomizer.ts";
import { persistReviewOutcome, type PersistReviewDeps, type PersistReviewInput } from "../src/services/review/persistReview.ts";
import { reviewCallContext } from "../src/services/review/reviewRules.ts";
import { hiddenExtraIndexes, reportTarget, visibleExtraMistakes } from "../src/services/review/reviewView.ts";
import {
  GO_AWAY_MARGIN_MS,
  RECONNECT_END_OFFER_ROUNDS,
  decideGoAwayReconnect,
  isSetupRejection,
  parseGoAwayTimeLeftMs,
} from "../src/services/providers/liveReconnect.ts";
import { reconnectCopy } from "../src/ui/call/reconnectNotice.ts";
import { buildLiveConfigAttempts } from "../server/liveConfig.ts";
import { sanitizeNextLesson } from "../server/feed.ts";
import { pickNextLesson } from "../src/data/nextLesson.ts";
import { sanitizeRecentSessions, summarizeRecentSessions } from "../src/data/coachContext.ts";

const root = path.resolve(import.meta.dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const goal = (id: string) => DEFAULT_GOALS.find((g) => g.id === id)!;

// ---------- PG-06 seedVersion ----------

const profile: UserProfileData = {
  email: "a@example.com", job: "j", surveyTopics: "s", phillyRole: "r", sttEngine: "gemini", ttsEngine: "gemini",
  lectureTime: "07:00", feedSecret: "sec", initialProgressConfigured: true, updatedAt: "2026-11-29T00:00:00.000Z",
};

function storedGoal(id: string, over: Partial<GoalData> = {}): GoalData {
  const seed = goal(id);
  return {
    ...seed,
    tutorPrompt: "OLD PROMPT",
    lessons: seed.lessons.slice(0, 3).map((l) => ({ index: l.index, title: `old ${l.index}` })),
    seedVersion: undefined,
    ...over,
  };
}

test("PG-06: every default goal carries the current seedVersion", () => {
  assert.ok(GOAL_SEED_VERSION >= 1);
  for (const g of DEFAULT_GOALS) assert.equal(g.seedVersion, GOAL_SEED_VERSION, g.id);
});

test("PG-06: a lower seedVersion refreshes tutorPrompt and lessons and loses no progress field", async () => {
  const existing: GoalData[] = [
    storedGoal("opic", { nextLessonIndex: 9, lessonsPerCall: 2, deadline: "2026-12-20", status: "paused" }),
    storedGoal("bluey", { nextLessonIndex: 4, lessons: [{ index: 1, title: "x", completed: true }, { index: 2, title: "y" }] }),
  ];
  const written: GoalSeedUpdate[][] = [];
  const res = await loadProfileAndGoals("u1", {
    getUserProfile: async () => profile,
    saveUserProfile: async () => {},
    getUserGoals: async () => existing,
    batchInitGoals: async () => assert.fail("goals exist: no initial write"),
    applyGoalSeedUpdates: async (_u, updates) => { written.push(updates); },
    defaultProfile: () => profile,
    defaultGoals: DEFAULT_GOALS,
  });
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].map((u) => u.goalId).sort(), ["bluey", "opic"]);
  for (const u of written[0]) {
    // Only the seed-owned fields are written: a stale read can never roll progress back.
    assert.deepEqual(Object.keys(u.fields).sort(), ["lessons", "seedVersion", "tutorPrompt"]);
  }
  const opic = res.goals.find((g) => g.id === "opic")!;
  assert.equal(opic.nextLessonIndex, 9);
  assert.equal(opic.lessonsPerCall, 2);
  assert.equal(opic.deadline, "2026-12-20");
  assert.equal(opic.status, "paused");
  assert.equal(opic.tutorPrompt, goal("opic").tutorPrompt);
  assert.equal(opic.lessons.length, goal("opic").lessons.length);
  assert.equal(opic.seedVersion, GOAL_SEED_VERSION);
  const bluey = res.goals.find((g) => g.id === "bluey")!;
  assert.equal(bluey.nextLessonIndex, 4);
  assert.equal(bluey.lessons.find((l) => l.index === 1)?.completed, true, "a lesson's own completed flag is kept");
  assert.ok(bluey.lessons.find((l) => l.index === 3)?.summary, "new lesson notes arrive");
});

test("PG-06: a current seedVersion, an unknown goal id and a failing write leave boot working", async () => {
  const current = storedGoal("opic", { seedVersion: GOAL_SEED_VERSION, nextLessonIndex: 5 });
  const custom = storedGoal("opic", { id: "custom", nextLessonIndex: 2 });
  assert.deepEqual(planGoalSeedUpdates([current, custom], DEFAULT_GOALS), []);

  let writes = 0;
  const same = await loadProfileAndGoals("u1", {
    getUserProfile: async () => profile, saveUserProfile: async () => {},
    getUserGoals: async () => [current], batchInitGoals: async () => {},
    applyGoalSeedUpdates: async () => { writes++; },
    defaultProfile: () => profile, defaultGoals: DEFAULT_GOALS,
  });
  assert.equal(writes, 0);
  assert.equal(same.goals[0], current);

  const old = storedGoal("travel", { nextLessonIndex: 6 });
  const failed = await loadProfileAndGoals("u1", {
    getUserProfile: async () => profile, saveUserProfile: async () => {},
    getUserGoals: async () => [old], batchInitGoals: async () => {},
    applyGoalSeedUpdates: async () => { throw new Error("offline"); },
    defaultProfile: () => profile, defaultGoals: DEFAULT_GOALS,
  });
  assert.equal(failed.goals[0], old, "boot goes on with the stored goal");
  assert.equal(failed.goals[0].nextLessonIndex, 6);
});

// ---------- PG-10 time zone ----------

test("PG-10: weekday, date key and override agree in America/New_York (and differ from KST)", () => {
  // 2026-11-30 02:00 UTC: Sunday 21:00 in Philadelphia, Monday 11:00 in Seoul.
  const now = Date.UTC(2026, 10, 30, 2, 0, 0);
  const ny = "America/New_York";
  assert.equal(zonedDateKey(now, ny), "2026-11-29");
  assert.equal(zonedDateKey(now), "2026-11-30");
  assert.equal(zonedWeekdayIndex(now, ny), 0);
  assert.equal(zonedWeekdayIndex(now), 1);
  assert.equal(routineForDay(now, ny).dayShort, "일");
  assert.equal(routineForDay(now, ny).isReviewDay, true);
  assert.equal(routineForDay(now).goalId, "opic");
  // the coach's "today" and its weekday come from the same zone
  assert.equal(kstTodayStr(now, ny), "2026-11-29");
  assert.equal(kstWeekdayKey(kstTodayStr(now, ny)), "sun");
  assert.equal(kstWeekdayKey(kstTodayStr(now)), "mon");
  assert.equal(nextLessonDate(undefined, "opic", kstTodayStr(now, ny), true), "2026-11-30");

  const store = new Map<string, string>();
  const storage: DailyOverrideStorage = {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k),
  };
  saveDailyOverride(storage, "u1", now, "philly", ny);
  // Same local day, two hours later (23:00, still Sunday in New York): the choice holds.
  assert.equal(loadDailyOverride(storage, "u1", now + 2 * 3600 * 1000, ["philly"], ny), "philly");
  // Seoul 00:00 on Dec 1 = 10:00 Nov 30 in New York: a KST-keyed override would have flipped at the wrong hour.
  const nyMonday = Date.UTC(2026, 10, 30, 15, 0, 0); // Mon 10:00 NY, Tue 00:00 KST
  assert.equal(kstDateKey(nyMonday, ny), "2026-11-30");
  assert.equal(kstDateKey(nyMonday), "2026-12-01");
  assert.equal(loadDailyOverride(storage, "u1", nyMonday, ["philly"], ny), null, "next local day: override is gone");
});

test("PG-10: before the profile zone is known, a New York user's override is not pruned by the KST default", () => {
  const ny = "America/New_York";
  const store = new Map<string, string>();
  const storage: DailyOverrideStorage = {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k),
  };
  const nyEvening = Date.UTC(2026, 11, 1, 3, 0, 0); // Mon Nov 30 22:00 NY = Tue Dec 1 12:00 KST
  saveDailyOverride(storage, "u1", nyEvening, "philly", ny);
  // First paint from the boot cache: profile not read yet, zone undefined (KST) -> date differs, but keepStale keeps it.
  assert.equal(loadDailyOverride(storage, "u1", nyEvening, undefined, undefined, true), null);
  assert.ok(store.has("onecall_today_track_override:u1"), "entry survives until the zone is known");
  // Profile arrives with New York: the same entry is today's choice.
  assert.equal(loadDailyOverride(storage, "u1", nyEvening, undefined, ny, false), "philly");
  // Without keepStale the old behavior holds: a past-day value is removed.
  assert.equal(loadDailyOverride(storage, "u1", nyEvening, undefined, undefined, false), null);
  assert.ok(!store.has("onecall_today_track_override:u1"));
});

test("PG-10: default zone is KST and unusable zones fall back; getTodayRoutine is gone", () => {
  assert.equal(DEFAULT_TIME_ZONE, "Asia/Seoul");
  assert.equal(normalizeTimeZone(undefined), "Asia/Seoul");
  assert.equal(normalizeTimeZone("Not/AZone"), "Asia/Seoul");
  assert.equal(normalizeTimeZone(" America/New_York "), "America/New_York");
  const t = Date.UTC(2026, 10, 22, 14, 59, 59); // Sun 23:59:59 KST
  assert.equal(kstDateKey(t), "2026-11-22");
  assert.equal(kstDateKey(t + 1000), "2026-11-23");
  for (const day of [0, 1, 2, 3, 4, 5, 6]) assert.ok(WEEKLY_ROUTINE[day]);
  assert.equal(/getTodayRoutine/.test(src("src/data/defaultGoals.ts")), false);
  assert.equal(/getTodayRoutine/.test(src("src/ui/home/HomeScreen.tsx")), false);
  assert.ok(src("src/ui/home/HomeScreen.tsx").includes("zonedWeekdayIndex(Date.now(), timeZone)"));
});

// ---------- PG-08 accent exceptions ----------

test("PG-08: bluey and travel Australia lessons allow an Australian accent; other lessons keep the ban", () => {
  const ph = DEFAULT_PROMPT_PLACEHOLDERS;
  const bluey = buildTodayLessonSystemPrompt(goal("bluey"), 3, ph, []);
  assert.match(bluey, /Australian accent/);
  assert.doesNotMatch(bluey, /Never imitate other characters or accents \(including Australian\)/);
  assert.match(bluey, /Lesson notes/);
  assert.match(bluey, /Practice lines: .*Keepy uppy/);
  assert.match(bluey, /Series words to listen for/);
  assert.doesNotMatch(bluey, /file requests/);
  assert.match(bluey, /paste a few lines/);

  const au = buildTodayLessonSystemPrompt(goal("travel"), 9, ph, []);
  assert.match(au, /Australian accent/);
  const us = buildTodayLessonSystemPrompt(goal("travel"), 2, ph, []);
  assert.match(us, /Never imitate other characters or accents \(including Australian\)/);
  assert.doesNotMatch(us, /Lesson notes/);
  assert.equal(allowsAustralianAccent(goal("travel"), "USA: pharmacy"), false);
  assert.equal(allowsAustralianAccent(goal("travel"), "Australia: beach"), true);
  assert.equal(allowsAustralianAccent(goal("opic"), "Australia trip"), false);
  const opic = buildTodayLessonSystemPrompt(goal("opic"), 1, ph, []);
  assert.match(opic, /file requests/);
});

test("PG-08: every Bluey lesson has episode notes and the PG-07 slim prompt still has only today's list line", () => {
  for (const l of goal("bluey").lessons) {
    assert.ok(l.summary && l.keyLines && l.keyLines.length >= 3, `bluey lesson ${l.index} notes`);
  }
  const p = buildTodayLessonSystemPrompt(goal("bluey"), 4, DEFAULT_PROMPT_PLACEHOLDERS, []);
  assert.doesNotMatch(p, /HOW THE CURRICULUM WORKS/);
  assert.match(p, /Daddy Robot/);
  assert.doesNotMatch(p, /Fruit Bat/);
});

// ---------- PG-09 weak points ----------

function mk(id: string, over: Partial<MistakeData> = {}): MistakeData {
  return {
    id, createdAt: "2026-11-20T01:00:00.000Z", source: "call", goalId: "opic", myPhrase: `my ${id}`, naturalPhrase: `nat ${id}`,
    reason: "r", sourceStt: "sttFinal", stage: 1, status: "reviewing", ...over,
  };
}

test("PG-09: weak point lines are 3 lines, this call first, one track only, no QA and no duplicates", () => {
  const text = buildWeakPointLines({
    goalId: "opic",
    thisCall: [
      { myPhrase: "I go yesterday", naturalPhrase: "I went yesterday", reason: "past" },
      { myPhrase: "bad", naturalPhrase: "good", reason: "x", unverified: true },
    ],
    recent: [
      mk("a", { createdAt: "2026-11-21T00:00:00.000Z" }),
      mk("b", { createdAt: "2026-11-22T00:00:00.000Z" }),
      mk("c", { goalId: "philly" }),
      mk("q", { source: "qa" }),
      mk("dup", { myPhrase: "I go yesterday", naturalPhrase: "I went yesterday" }),
    ],
  });
  const lines = text.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /I go yesterday/);
  assert.match(lines[1], /my b/);
  assert.match(lines[2], /my a/);
  assert.equal(text.includes("bad"), false);
  assert.equal(text.includes("philly"), false);
  assert.equal(buildWeakPointLines({ goalId: "opic", thisCall: [], recent: [] }), "");
});

test("PG-09: the learner's own weak points win; auto text fills 'none yet'; saving an untouched auto text stays auto", () => {
  assert.equal(effectiveWeakPoints("articles", "auto line"), "articles");
  assert.equal(effectiveWeakPoints("none yet", "auto line"), "auto line");
  assert.equal(effectiveWeakPoints("", undefined), "");
  const ph = placeholdersFromProfile({ opicWeakPoints: "my own", phillyWeakPoints: "none yet", autoWeakPoints: { opic: "AUTO-O", philly: "AUTO-P", travel: "AUTO-T" } });
  assert.equal(ph.opicWeakPoints, "my own");
  assert.equal(ph.phillyWeakPoints, "AUTO-P");
  assert.equal(ph.travelWeakPoints, "AUTO-T");
  assert.equal(placeholdersFromProfile({}).opicWeakPoints, "none yet");
  assert.equal(manualWeakPointsToSave("AUTO-P", "none yet", "AUTO-P"), "none yet");
  assert.equal(manualWeakPointsToSave("AUTO-P edited", "none yet", "AUTO-P"), "AUTO-P edited");
  assert.equal(manualWeakPointsToSave("typed", "", undefined), "typed");
  assert.equal(weakPointFieldForGoal("bluey"), null);
  // end to end into the tutor prompt
  const call = buildTodayLessonSystemPrompt(goal("opic"), 1, placeholdersFromProfile({ autoWeakPoints: { opic: '"I go" -> "I went"' } }), []);
  assert.match(call, /Recent weak points: "I go" -> "I went"/);
});

test("PG-09: coach memory weak points are added to the call prompt, only for tracks that have the placeholder", () => {
  const ph = { ...DEFAULT_PROMPT_PLACEHOLDERS, opicWeakPoints: "A line" };
  const out = withCoachWeakPoints(ph, "opic", ["articles", "A line", "  prepositions  ", "x", "y"], 3);
  assert.match(out.opicWeakPoints, /^A line\nAlso told to the coach: articles; prepositions; x$/);
  assert.equal(withCoachWeakPoints(ph, "bluey", ["articles"]), ph);
  assert.equal(withCoachWeakPoints(ph, "opic", []), ph);
  assert.match(withCoachWeakPoints(DEFAULT_PROMPT_PLACEHOLDERS, "philly", ["x"]).phillyWeakPoints, /^Also told to the coach: x$/);
  assert.ok(src("src/ui/call/NewCallScreen.tsx").includes("withCoachWeakPoints(placeholders, goal.id, coachWeak)"));
});

function persistDeps(calls: string[], over: Partial<PersistReviewDeps> = {}): PersistReviewDeps {
  return {
    deleteCallMistakesForSession: async () => 0,
    saveCallMistakes: async (_u, docs) => docs.map((_, i) => `id-${i}`),
    applyCallMistakeUpdates: async () => ({ graduatedCount: 0, reopenedCount: 0 }),
    saveSessionReview: async () => {},
    advanceGoalAfterCompletedCall: async () => "advanced",
    saveAutoWeakPoints: async (_u, field, text) => { calls.push(`${field}:${text}`); return { field, text }; },
    ...over,
  };
}
function persistInput(over: Partial<PersistReviewInput> = {}): PersistReviewInput {
  const review: SessionReviewData = {
    overallEvaluation: "ok", estimatedLevel: "IH",
    mistakes: [{ myPhrase: "I go yesterday", naturalPhrase: "I went yesterday", reason: "past tense", sourceStt: "sttFinal" }],
    keyExpressions: [], usedCorrectly: [], repeatedMistakes: [], keepSyncText: "", generatedAt: "2026-11-29T00:00:00.000Z",
  };
  const stt: SttFinalData = { transcript: "I go yesterday", sourceStt: "sttFinal", createdAt: "x", engine: "e", mode: "VERBATIM" };
  return {
    userId: "u1", sessionId: "s1", goalId: "opic", lessonIndex: 2, lessonTitle: "t", review, sttFinal: stt, sourceStt: "sttFinal",
    isQa: false, tomorrow: "2026-11-30", nowIso: "2026-11-29T00:00:00.000Z", reviewingMistakes: [mk("r1")], graduatedMistakes: [], ...over,
  };
}

test("PG-09: saving a review writes the track's weak points; QA, Bluey and a learner-written value write nothing", async () => {
  const calls: string[] = [];
  const res = await persistReviewOutcome(persistDeps(calls), persistInput());
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^opic:"I go yesterday" -> "I went yesterday" \(past tense\)\n"my r1" -> "nat r1"/);
  assert.equal(res.weakPointsUpdate?.field, "opic");

  const qaCalls: string[] = [];
  const qa = await persistReviewOutcome(persistDeps(qaCalls), persistInput({ isQa: true }));
  assert.deepEqual(qaCalls, []);
  assert.equal(qa.weakPointsUpdate, undefined);

  const blueyCalls: string[] = [];
  await persistReviewOutcome(persistDeps(blueyCalls), persistInput({ goalId: "bluey" }));
  assert.deepEqual(blueyCalls, []);

  // the dep returns null when the learner wrote their own text for the track (db.saveAutoWeakPoints): nothing changes
  const manual = await persistReviewOutcome(persistDeps([], { saveAutoWeakPoints: async () => null }), persistInput());
  assert.equal(manual.weakPointsUpdate, undefined);
  // a failing profile write never fails the review
  const failing = await persistReviewOutcome(persistDeps([], { saveAutoWeakPoints: async () => { throw new Error("x"); } }), persistInput());
  assert.equal(failing.review.mistakesSaved, true);
  assert.equal(failing.weakPointsUpdate, undefined);
  // the db function itself keeps the manual value first
  const db = src("src/services/firebase/db.ts");
  assert.ok(db.includes("if (!isBlankWeakPoints(manual)) return null;"));
});

// ---------- X-12 next lesson in the feed sync ----------

test("X-12: syncFeed sends the next lesson (goalId, lessonIndex, title); the server keeps only a well-formed one", () => {
  const goals = [
    { id: "opic", nextLessonIndex: 4, status: "active", lessons: [{ index: 4, title: "Survey topic 1" }] },
    { id: "philly", nextLessonIndex: 2, status: "active", lessons: [{ index: 2, title: "Morning meeting" }] },
    { id: "bluey", nextLessonIndex: 1, status: "paused", lessons: [{ index: 1, title: "Magic Xylophone" }] },
  ];
  // Monday 2026-11-30 evening (KST hour 22): the next lecture is Tuesday's = philly
  assert.deepEqual(pickNextLesson(goals, undefined, "2026-11-30", 22), { goalId: "philly", lessonIndex: 2, title: "Morning meeting" });
  // before 05:00 the day's own lecture is still to come: Monday = opic
  assert.deepEqual(pickNextLesson(goals, undefined, "2026-11-30", 3), { goalId: "opic", lessonIndex: 4, title: "Survey topic 1" });
  // Tuesday evening: Wednesday is bluey but paused -> skipped, then the next scheduled day with an active track (Thursday philly)
  assert.equal(pickNextLesson(goals, undefined, "2026-12-01", 22)?.goalId, "philly");
  assert.equal(pickNextLesson([], undefined, "2026-11-30", 22), null);
  assert.deepEqual(sanitizeNextLesson({ goalId: "opic", lessonIndex: 4, title: "  A  b " }), { goalId: "opic", lessonIndex: 4, title: "A b" });
  assert.equal(sanitizeNextLesson({ goalId: "../x", lessonIndex: 4, title: "t" }), undefined);
  assert.equal(sanitizeNextLesson({ goalId: "opic", lessonIndex: 0, title: "t" }), undefined);
  assert.equal(sanitizeNextLesson({ goalId: "opic", lessonIndex: 1.5, title: "t" }), undefined);
  assert.equal(sanitizeNextLesson(null), undefined);
  assert.ok(src("src/services/feed/feedService.ts").includes("...(nextLesson ? { nextLesson } : {})"));
  assert.ok(src("server.ts").includes("sanitizeNextLesson(nextLesson)"));
});

// ---------- PG-11 coach ----------

test("PG-11: the coach has no lookup tools and gets recentSessions and the profile time zone", () => {
  const server = src("server.ts");
  assert.equal(server.includes("get_progress"), false);
  assert.equal(server.includes("get_mistake_stats"), false);
  assert.ok(server.includes("sanitizeRecentSessions(rawRecentSessions)"));
  assert.ok(server.includes("todayKst: todayKey"));
  const modal = src("src/ui/coach/CoachModal.tsx");
  assert.ok(modal.includes("recentSessions,"));
  assert.ok(modal.includes("timeZone: normalizeTimeZone(timeZone)"));
});

test("PG-11: recent sessions are the last 7 days, newest first, without QA calls, in the learner's zone", () => {
  const now = Date.UTC(2026, 10, 30, 2, 0, 0);
  const day = 24 * 3600 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const out = summarizeRecentSessions(
    [
      { goalId: "opic", lessonIndex: 3, startedAt: iso(now - 1 * day), status: "done", review: { lessonAdvanced: true } },
      { goalId: "philly", lessonIndex: 1, startedAt: iso(now - 2 * day), status: "pending_review" },
      { goalId: "opic", lessonIndex: 9, startedAt: iso(now - 9 * day), status: "done" },
      { goalId: "opic", lessonIndex: 4, startedAt: iso(now - 1 * day), status: "done", source: "qa" },
    ],
    now,
    "America/New_York"
  );
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { date: "2026-11-28", goalId: "opic", lessonIndex: 3, status: "done", advanced: true });
  assert.equal(out[1].goalId, "philly");
  assert.deepEqual(sanitizeRecentSessions([{ date: "bad", goalId: "x" }, { date: "2026-11-28", goalId: "opic", lessonIndex: 2, status: "done", extra: 1 }, 5]), [
    { date: "2026-11-28", goalId: "opic", lessonIndex: 2, status: "done" },
  ]);
});

// ---------- CL-05 / CL-06 / CL-13 ----------

test("CL-05: only a refused setup drops the resume handle; timeouts, offline and plain drops keep it", () => {
  assert.equal(isSetupRejection({ code: 1007, reason: "" }), true);
  assert.equal(isSetupRejection({ code: 1008, reason: "policy" }), true);
  assert.equal(isSetupRejection({ code: 1011, reason: "Invalid session handle" }), true);
  assert.equal(isSetupRejection({ reason: "Resumption handle expired" }), true);
  assert.equal(isSetupRejection({ code: 1006, reason: "" }), false);
  assert.equal(isSetupRejection({ code: 1001, reason: "going away" }), false);
  assert.equal(isSetupRejection({ reason: "Live connect timeout after 10000ms" }), false);
  assert.equal(isSetupRejection({ reason: "fetch failed: network" }), false);
  assert.equal(isSetupRejection({ code: 1007, reason: "timeout" }), false);
  const provider = src("src/services/providers/geminiLiveProvider.ts");
  assert.ok(provider.includes('if (this.resumeHandle && (err as any)?.setupRejected === true)'));
  assert.ok(provider.includes("closed.setupRejected = isSetupRejection({ code: event.code, reason: event.reason })"));
});

test("CL-05: the relay's second attempt keeps sessionResumption, and ready reports resumed", () => {
  const withHandle = buildLiveConfigAttempts({ voiceName: "Kore", systemInstruction: "s", resumeHandle: "h-1" });
  assert.equal(withHandle.length, 2);
  for (const a of withHandle) {
    assert.deepEqual(a.config.sessionResumption, { handle: "h-1" });
    assert.equal(a.resumed, true);
  }
  assert.equal("contextWindowCompression" in withHandle[1].config, false);
  const fresh = buildLiveConfigAttempts({ voiceName: "Kore", systemInstruction: "s" });
  for (const a of fresh) {
    assert.equal("sessionResumption" in a.config, true, "a fresh session still asks for resume handles");
    assert.equal(a.resumed, false);
  }
  const server = src("server.ts");
  assert.ok(server.includes("resumed: activeResumed"));
  assert.ok(server.includes("setupRejected: isSetupRejection("));
});

test("CL-06: a GoAway reconnects at the earlier of the turn end and timeLeft - 2 s", () => {
  assert.equal(parseGoAwayTimeLeftMs("50s"), 50000);
  assert.equal(parseGoAwayTimeLeftMs("1.5s"), 1500);
  assert.equal(parseGoAwayTimeLeftMs(30), 30000);
  assert.equal(parseGoAwayTimeLeftMs({ seconds: 12, nanos: 500000000 }), 12500);
  assert.equal(parseGoAwayTimeLeftMs(undefined), null);
  assert.equal(parseGoAwayTimeLeftMs("soon"), null);
  const base = { goAwayAtMs: 1_000_000, timeLeftMs: 20000 };
  assert.deepEqual(decideGoAwayReconnect({ ...base, nowMs: 1_000_000, turnComplete: false }), { reconnectNow: false, waitMs: 20000 - GO_AWAY_MARGIN_MS });
  assert.deepEqual(decideGoAwayReconnect({ ...base, nowMs: 1_005_000, turnComplete: true }), { reconnectNow: true, waitMs: 0 }, "turn ended first");
  assert.deepEqual(decideGoAwayReconnect({ ...base, nowMs: 1_000_000 + 18000, turnComplete: false }), { reconnectNow: true, waitMs: 0 }, "deadline first");
  assert.deepEqual(decideGoAwayReconnect({ ...base, timeLeftMs: 1500, nowMs: 1_000_000, turnComplete: false }), { reconnectNow: true, waitMs: 0 });
  assert.deepEqual(decideGoAwayReconnect({ goAwayAtMs: 1, nowMs: 1, timeLeftMs: null, turnComplete: false }), { reconnectNow: true, waitMs: 0 }, "unknown time: as before");
  const provider = src("src/services/providers/geminiLiveProvider.ts");
  assert.ok(provider.includes("this.onGoAway(msg.goAway.timeLeft ?? msg.goAway.timeLimit)"));
  assert.ok(provider.includes("this.onGoAway(msg.timeLeft ?? msg.timeLimit)"));
  assert.equal((provider.match(/this\.onTurnCompleteForGoAway\(\);/g) || []).length, 2);
  // the generation rules stay: a deferred GoAway is dropped when the generation moved on
  assert.ok(provider.includes("if (gen !== this.connectionGeneration || !this.isConnected) return;"));
});

test("CL-13: after 2 failed reconnect rounds the call offers 「끝내고 복기」 and the notice changes wording", () => {
  assert.equal(RECONNECT_END_OFFER_ROUNDS, 2);
  const first = reconnectCopy(0);
  const mid = reconnectCopy(1);
  const late = reconnectCopy(2);
  assert.equal(first.offerEndAndReview, false);
  assert.equal(mid.offerEndAndReview, false);
  assert.equal(late.offerEndAndReview, true);
  assert.match(first.banner, /대화는 그대로 이어져요/);
  assert.doesNotMatch(mid.banner, /그대로 이어져요/);
  assert.doesNotMatch(late.banner, /그대로 이어져요/);
  assert.notEqual(mid.banner, late.banner);
  assert.equal(reconnectCopy(5).offerEndAndReview, true);
  const screen = src("src/ui/call/NewCallScreen.tsx");
  assert.ok(screen.includes('data-testid="end-and-review"'));
  assert.ok(screen.includes("onReconnectRound: (rounds)"));
  assert.ok(screen.includes("끝내고 복기"));
  const provider = src("src/services/providers/geminiLiveProvider.ts");
  assert.ok(provider.includes("this.setReconnectFailures(this.reconnectFailures + 1)"));
});

// ---------- X-10 ----------

test("X-10: injected due mistake ids and the in-call memo reach /api/review", () => {
  const ctx = reviewCallContext({
    injectedMistakeIds: ["m1", "m2", "m2", "m3", "m4", ""],
    inCallMemo: [{ myPhrase: "I go", naturalPhrase: "I went", rule: "past" }, { myPhrase: 5 as any, naturalPhrase: "x" }],
  });
  assert.deepEqual(ctx.injectedMistakeIds, ["m1", "m2", "m3"]);
  assert.deepEqual(ctx.inCallMemo, [{ myPhrase: "I go", naturalPhrase: "I went", rule: "past" }]);
  assert.deepEqual(reviewCallContext(undefined), {});
  assert.deepEqual(reviewCallContext({ injectedMistakeIds: [], inCallMemo: [] }), {});

  const screen = src("src/ui/call/NewCallScreen.tsx");
  assert.ok(screen.includes("injectedMistakeIds: injectedMistakeIdsRef.current"));
  assert.ok(screen.includes("inCallMemo: providerRef.current.getCorrectionMemo?.() ?? []"));
  const pipeline = src("src/services/review/reviewPipeline.ts");
  assert.ok(pipeline.includes("...reviewCallContext(sess)"));
  const server = src("server.ts");
  assert.ok(server.includes("injectedMistakeIds = []"));
  assert.ok(server.includes("inCallMemo = []"));
  assert.match(server, /\[이번 통화 프롬프트에 넣은 복습 실수 ID/);
  const db = src("src/services/firebase/db.ts");
  assert.ok(db.includes("injectedMistakeIds?: string[];"));
  assert.ok(db.includes("inCallMemo?: CallCorrection[];"));
});

// ---------- QZ-12 ----------

test("QZ-12: extraMistakes are listed, can be reported (existing report path) and stay hidden when reopened", () => {
  const review = {
    extraMistakes: [
      { id: "e1", myPhrase: "a", naturalPhrase: "A", reason: "r" },
      { id: "e2", myPhrase: "b", naturalPhrase: "B", reason: "r", hidden: true },
      { id: "e3", myPhrase: "c", naturalPhrase: "C", reason: "r", unverified: true },
      { id: "e4", myPhrase: "d", naturalPhrase: "D", reason: "r" },
    ],
  };
  assert.deepEqual(visibleExtraMistakes(review).map((e) => e.item.id), ["e1", "e4"]);
  assert.deepEqual(visibleExtraMistakes(review, new Set([0])).map((e) => e.item.id), ["e4"]);
  assert.deepEqual([...hiddenExtraIndexes(review)], [1]);
  assert.deepEqual(visibleExtraMistakes({}), []);
  // the report goes through hideReportedMistake with index -1 so a primary mistake at the same position is not touched
  assert.deepEqual(reportTarget("extra", 3, { id: "e4", myPhrase: "d" }), { index: -1, myPhrase: "d", mistakeId: "e4" });
  assert.deepEqual(reportTarget("primary", 3, { myPhrase: "d" }), { index: 3, myPhrase: "d" });
  const modal = src("src/ui/review/ReviewModal.tsx");
  assert.ok(modal.includes('data-testid="extra-mistakes"'));
  assert.ok(modal.includes('handleReportNotMyWord(index, item, "extra")'));
  assert.equal((modal.match(/이건 내가 한 말이 아니에요<\/span>/g) || []).length, 2);
});
