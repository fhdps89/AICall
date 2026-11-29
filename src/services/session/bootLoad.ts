import type { GoalData, UserProfileData } from "../firebase/db";

export type GoalSeedUpdate = {
  goalId: string;
  fields: Pick<GoalData, "tutorPrompt" | "lessons" | "seedVersion">;
};

export interface BootLoadDeps {
  getUserProfile: (uid: string) => Promise<UserProfileData | null>;
  saveUserProfile: (uid: string, profile: UserProfileData) => Promise<void>;
  getUserGoals: (uid: string) => Promise<GoalData[]>;
  batchInitGoals: (uid: string, goals: GoalData[]) => Promise<void>;
  /** PG-06: writes only the seed-owned fields (tutorPrompt, lessons, seedVersion). Optional: without it nothing is migrated. */
  applyGoalSeedUpdates?: (uid: string, updates: GoalSeedUpdate[]) => Promise<void>;
  defaultProfile: () => UserProfileData;
  defaultGoals: GoalData[];
}

/**
 * PG-06: which existing goal documents are behind the app's seed and what to write for them. Only
 * tutorPrompt, lessons and seedVersion are taken from the seed; nextLessonIndex, lessonsPerCall, deadline and
 * status are not part of the result, so a migration can never move the learner's progress. Lessons keep their
 * own `completed` flag by index. A goal whose id is not in the seed (or that is already current) is left alone.
 */
export function planGoalSeedUpdates(existing: GoalData[], seeds: GoalData[]): GoalSeedUpdate[] {
  const seedById = new Map(seeds.map((g) => [g.id, g]));
  const updates: GoalSeedUpdate[] = [];
  for (const goal of existing) {
    const seed = seedById.get(goal.id);
    const seedVersion = seed?.seedVersion ?? 0;
    if (!seed || seedVersion <= (goal.seedVersion ?? 0)) continue;
    const completedByIndex = new Map(
      (goal.lessons || []).filter((l) => l.completed).map((l) => [l.index, true] as const)
    );
    updates.push({
      goalId: goal.id,
      fields: {
        tutorPrompt: seed.tutorPrompt,
        lessons: seed.lessons.map((l) => (completedByIndex.has(l.index) ? { ...l, completed: true } : { ...l })),
        seedVersion,
      },
    });
  }
  return updates;
}

/** The goals as they will be after `updates` were written (progress fields untouched). */
export function applyGoalSeedLocally(goals: GoalData[], updates: GoalSeedUpdate[]): GoalData[] {
  if (updates.length === 0) return goals;
  const byId = new Map(updates.map((u) => [u.goalId, u.fields]));
  return goals.map((g) => (byId.has(g.id) ? { ...g, ...byId.get(g.id)! } : g));
}

/** Load user profile and goals in parallel, initializing missing defaults independently. */
export async function loadProfileAndGoals(
  uid: string,
  deps: BootLoadDeps
): Promise<{ profile: UserProfileData; goals: GoalData[] }> {
  const [existingProfile, existingGoals] = await Promise.all([
    deps.getUserProfile(uid),
    deps.getUserGoals(uid),
  ]);

  const profilePromise = existingProfile
    ? Promise.resolve(existingProfile)
    : (() => {
        const created = deps.defaultProfile();
        return deps.saveUserProfile(uid, created).then(() => created);
      })();

  const goalsPromise =
    existingGoals.length > 0
      ? migrateGoalSeeds(uid, existingGoals, deps)
      : deps.batchInitGoals(uid, deps.defaultGoals).then(() => deps.defaultGoals);

  const [profile, goals] = await Promise.all([profilePromise, goalsPromise]);
  return { profile, goals };
}

/** A failed seed write never blocks boot: the goals stay as read and the next boot tries again. */
async function migrateGoalSeeds(uid: string, existingGoals: GoalData[], deps: BootLoadDeps): Promise<GoalData[]> {
  if (!deps.applyGoalSeedUpdates) return existingGoals;
  const updates = planGoalSeedUpdates(existingGoals, deps.defaultGoals);
  if (updates.length === 0) return existingGoals;
  try {
    await deps.applyGoalSeedUpdates(uid, updates);
    return applyGoalSeedLocally(existingGoals, updates);
  } catch (err) {
    console.warn("[bootLoad] Goal seed update failed; keeping the stored prompts for now:", err);
    return existingGoals;
  }
}
