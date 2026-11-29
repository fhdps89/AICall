import React, { useState, useEffect, useMemo, useRef } from "react";
import { friendlyError } from "../common/friendlyError";
import { useDevMode } from "../../data/devMode";
import { User } from "firebase/auth";
import {
  GoalData,
  MistakeData,
  getUserMistakes,
  advanceMistakeAfterLesson,
  getKSTToday,
  UserPlanData,
  WeeklyPattern,
  UserSettingsData,
  initUserPlanIfMissing,
  getUserPlan,
  getUserSettings,
  getPlanChanges,
  createPlanChange,
  DEFAULT_WEEKLY_PATTERN,
} from "../../services/firebase/db";
import { WEEKLY_ROUTINE, routineForDay } from "../../data/defaultGoals";
import { zonedWeekdayIndex } from "../../data/timeZone";
import { isTrackComplete } from "../../data/lessonPace";
import {
  diffDaysKst,
  deadlineKstDay,
  hasOpicMockProposal,
  isInOpicMockWindow,
  opicMockSystemKey,
} from "../../data/opicMockProposal";
import { PromptPlaceholders, hydrateTutorPrompt } from "../../data/promptCustomizer";
import {
  Settings,
  LogOut,
  Calendar,
  BookOpen,
  ChevronRight,
  ChevronDown,
  FileText,
  Sparkles,
  CheckCircle,
  ExternalLink,
  Layers,
  PhoneCall,
  GraduationCap,
  Wrench,
  Clock,
  ArrowRight,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Play,
  MessageSquare,
  Flame,
} from "lucide-react";
import { QuizModal } from "../quiz/QuizModal";
import { MorningLectureCard } from "../lecture/MorningLectureCard";
import { MistakeClustersCard } from "./MistakeClustersCard";
import { fetchMistakeClusters } from "../../services/mistakes/clusterService";
import type { MistakeCluster } from "../../services/mistakes/clusterRequest";
import {
  invalidateHomeFeedSync,
  syncFeedFromHome,
  syncFeedNow,
} from "../../services/feed/feedService";
import {
  createLatestOnly,
  failMistakes,
  initialMistakeState,
  pickFeedSyncMode,
  rememberMistakes,
  reviewCardView,
  type LatestOnly,
  type MistakeLoadState,
} from "../../services/mistakes/mistakeLoadState";
import { markBoot, settleBootPhase } from "../../services/perf/bootTiming";
import { KeepImportModal } from "../keep/KeepImportModal";
import { SttBenchmarkModal } from "../sttBench/SttBenchmarkModal";
import { CoachModal } from "../coach/CoachModal";
import { LessonChangeSheet } from "./LessonChangeSheet";
import { TrackPickerSheet } from "./TrackPickerSheet";
import {
  buildTrackOptions,
  resolveTrackPick,
  type TrackPickerMode,
} from "./trackOptions";
import { loadDailyOverride, saveDailyOverride } from "./dailyTrackOverride";
import { getUsageMonths, USAGE_UPDATED_EVENT } from "../../services/usage/usageService";
import {
  deriveHomeLearningStatus,
  getRecentMonthKeys,
  restBannerTitle,
  summarizeLearningLog,
  type LearningLogSummary,
} from "../../services/usage/learningLog";

interface HomeScreenProps {
  user: User;
  goals: GoalData[];
  placeholders: PromptPlaceholders;
  focus?: "lecture" | null;
  onFocusHandled?: () => void;
  onUpdateGoalProgress: (goalId: string, nextLessonIndex: number) => Promise<void>;
  /** 「1과부터 다시 시작」 on a finished track. Only ever called from the learner's own button press. */
  onRestartTrack?: (goalId: string) => Promise<void>;
  /** Re-read goals from Firestore (after the coach changed a deadline / lesson / status). */
  onGoalsChanged?: () => Promise<void>;
  onStartCall: (goal: GoalData, lessonIndex: number) => void;
  onOpenSettings: () => void;
  onLogout: () => void;
  /** Number of unfinished calls; when > 0 a flow banner is shown at the top of the page. */
  unfinishedCount?: number;
  onOpenUnfinished?: () => void;
  /** True until latest goals are confirmed from server (syncing or failed): start/change buttons are disabled. */
  goalsSyncing?: boolean;
  /** True when the server check for latest goals failed; shows a notice and a retry button. */
  goalsSyncFailed?: boolean;
  onRetryGoalsSync?: () => void;
  /** Profile time zone (IANA) for the weekday routine and the "today's track" override; default Asia/Seoul (PG-10). */
  timeZone?: string;
  /** False until the profile (and so its timeZone) has been read; the day override is not pruned before that. */
  timeZoneReady?: boolean;
}

const EMPTY_MISTAKES: MistakeData[] = [];

/** Mock-exam proposals being created right now, so a double mount cannot create two. */
const opicMockInFlight = new Set<string>();

export const HomeScreen: React.FC<HomeScreenProps> = ({
  user,
  goals,
  placeholders,
  focus = null,
  onFocusHandled,
  onUpdateGoalProgress,
  onRestartTrack,
  onGoalsChanged,
  onStartCall,
  onOpenSettings,
  onLogout,
  unfinishedCount = 0,
  onOpenUnfinished,
  goalsSyncing = false,
  goalsSyncFailed = false,
  onRetryGoalsSync,
  timeZone,
  timeZoneReady = true,
}) => {
  const devMode = useDevMode();
  const [selectedPromptGoal, setSelectedPromptGoal] = useState<GoalData | null>(null);
  const [showPromptModal, setShowPromptModal] = useState(false);
  const [promptViewMode, setPromptViewMode] = useState<"raw" | "hydrated">("hydrated");

  // B-5 Spaced Repetition Due Mistakes State
  const [mistakeState, setMistakeState] = useState<MistakeLoadState>(() =>
    initialMistakeState(user.uid)
  );
  const today = getKSTToday();
  const view = useMemo(() => reviewCardView(mistakeState, today), [mistakeState, today]);
  const dueMistakes = view.kind === "counts" ? view.due : EMPTY_MISTAKES;
  const allMistakes = mistakeState.status === "ready" ? mistakeState.all : EMPTY_MISTAKES;
  const [showDebugSection, setShowDebugSection] = useState<boolean>(false);
  const [advancingId, setAdvancingId] = useState<string | null>(null);
  const [debugToast, setDebugToast] = useState<string | null>(null);
  const [showQuizModal, setShowQuizModal] = useState<boolean>(false);
  const [showKeepImport, setShowKeepImport] = useState<boolean>(false);
  const [showSttBench, setShowSttBench] = useState<boolean>(false);
  const [showCoachModal, setShowCoachModal] = useState<boolean>(false);

  // B-9 Plan & Coach States
  const [userPlan, setUserPlan] = useState<UserPlanData | null>(null);
  const [userSettings, setUserSettings] = useState<UserSettingsData | null>(null);
  const [learningSummary, setLearningSummary] = useState<LearningLogSummary | null>(null);
  const learningReqRef = useRef(0);
  const learningInFlightRef = useRef<Promise<void> | null>(null);
  const [mistakeClusters, setMistakeClusters] = useState<MistakeCluster[] | null>(null);
  const clusterReqRef = useRef(0);
  const clusterAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const pendingFeedChangedRef = useRef(false);
  const mistakeReqRef = useRef<LatestOnly | null>(null);
  if (!mistakeReqRef.current) {
    mistakeReqRef.current = createLatestOnly();
  }

  const loadMistakes = async (reason: "mount" | "changed" = "changed") => {
    if (reason === "changed") {
      pendingFeedChangedRef.current = true;
      invalidateHomeFeedSync(user.uid);
    }
    const reqId = mistakeReqRef.current!.begin();
    const isCurrent = () => mountedRef.current && mistakeReqRef.current!.isLatest(reqId);
    setMistakeState((prev) =>
      prev.status === "ready"
        ? { ...prev, refreshing: true }
        : prev.status === "error"
        ? { status: "loading" }
        : prev
    );
    try {
      // Mark when the read settles, even if this mount was already superseded.
      const all = await settleBootPhase("mistakes", () => getUserMistakes(user.uid));
      if (!isCurrent()) return;
      rememberMistakes(user.uid, all);
      setMistakeState({ status: "ready", all, refreshing: false });

      // B-8: keep the Grok Bot feed's candidate list fresh (no scheduler server)
      const feedSyncMode = pickFeedSyncMode(reason, pendingFeedChangedRef.current);
      pendingFeedChangedRef.current = false;
      const feedSync =
        feedSyncMode === "now"
          ? syncFeedNow(user.uid, { mistakes: all })
          : syncFeedFromHome(user.uid, all);
      feedSync.catch((e) => console.warn("[HomeScreen] feed sync failed:", e));

      // Background mistake clustering (never blocks home render, call, or quiz)
      clusterAbortRef.current?.abort();
      const controller = new AbortController();
      clusterAbortRef.current = controller;
      const clusterReqId = ++clusterReqRef.current;
      void fetchMistakeClusters(user.uid, all, controller.signal)
        .then((clusters) => {
          if (
            mountedRef.current &&
            clusterReqId === clusterReqRef.current &&
            !controller.signal.aborted
          ) {
            setMistakeClusters(clusters);
          }
        })
        .catch(() => {});
    } catch (err) {
      if (!isCurrent()) return;
      console.warn("[HomeScreen] Failed to load mistakes:", err);
      setMistakeState((prev) =>
        failMistakes(prev, friendlyError(err, "복습 목록을 불러오지 못했어요."))
      );
    }
  };

  const loadPlanAndSettings = async () => {
    if (!user?.uid) return;
    try {
      const p = await initUserPlanIfMissing(user.uid);
      setUserPlan(p);
      const s = await getUserSettings(user.uid);
      setUserSettings(s);

      // B-9 Requirement 2: OPIc 시험 날짜(deadline) 1~2주 전 모의고사 배치 자동 제안 (승인 전엔 plan/goals 미반영)
      checkOpicDeadlineMockProposal(user.uid, goals, p);
    } catch (err) {
      console.warn("[HomeScreen] Plan load error:", err);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    markBoot("home");
    if (!user?.uid) return;
    setMistakeState(initialMistakeState(user.uid));
    void loadMistakes("mount");
    loadPlanAndSettings();

    const refreshLearningSummary = () => {
      if (learningInFlightRef.current) {
        return learningInFlightRef.current;
      }
      const reqId = ++learningReqRef.current;
      const today = getKSTToday();
      let promise: Promise<void> | null = null;
      promise = (async () => {
        try {
          const months = await getUsageMonths(user.uid, getRecentMonthKeys(today, 3));
          if (reqId === learningReqRef.current) {
            setLearningSummary(summarizeLearningLog(months, today));
          }
        } catch {
          // 실패 시 두 표시 모두 숨긴다.
          if (reqId === learningReqRef.current) {
            setLearningSummary(null);
          }
        } finally {
          if (learningInFlightRef.current === promise) {
            learningInFlightRef.current = null;
          }
        }
      })();
      learningInFlightRef.current = promise;
      return promise;
    };

    void refreshLearningSummary();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshLearningSummary();
      }
    };
    const handleUsageUpdated = () => {
      void refreshLearningSummary();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener(USAGE_UPDATED_EVENT, handleUsageUpdated);

    return () => {
      mountedRef.current = false;
      pendingFeedChangedRef.current = false;
      mistakeReqRef.current?.invalidate();
      learningReqRef.current += 1;
      learningInFlightRef.current = null;
      clusterReqRef.current += 1;
      clusterAbortRef.current?.abort();
      clusterAbortRef.current = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener(USAGE_UPDATED_EVENT, handleUsageUpdated);
    };
  }, [user?.uid]);

  const { streakDays, restDays } = deriveHomeLearningStatus(learningSummary);

  // Handle B-5 Requirement 2: advanceMistakeAfterLesson (임시 디버그)
  const handleAdvanceMistake = async (mistakeId: string, phrase: string) => {
    if (!user?.uid) return;
    setAdvancingId(mistakeId);
    try {
      const res = await advanceMistakeAfterLesson(user.uid, mistakeId);
      await loadMistakes("changed");
      setDebugToast(
        `"${phrase}" 진행 완료: ${res.prevStage}일차 ➔ ${res.nextStage}일차 (${res.nextStatus === "deferred" ? "보류 전환" : res.nextStatus}) | 다음 복습: ${res.nextReviewAt}`
      );
      setTimeout(() => setDebugToast(null), 4000);
    } catch (err: any) {
      alert(`단계 진행 오류: ${friendlyError(err)}`);
    } finally {
      setAdvancingId(null);
    }
  };

  // B-9 Requirement 2: 홈 「오늘 수업」은 plan.weeklyPattern + goals.nextLessonIndex로 계산.
  // 하드코드 WEEKLY_ROUTINE만 보지 말고 plan이 있으면 plan 우선.
  // 요일·날짜 키는 모두 프로필 시간대 하나로 계산한다(PG-10). 시간대가 없으면 KST.
  const todayRoutine = routineForDay(Date.now(), timeZone);
  const kstDayIndex = zonedWeekdayIndex(Date.now(), timeZone); // 0 = sun, 1 = mon, ..., 6 = sat
  const DAY_KEYS: Array<keyof WeeklyPattern> = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const currentDayKey = DAY_KEYS[kstDayIndex];

  const [showMore, setShowMore] = useState<boolean>(false);
  const [overrideGoalId, setOverrideGoalId] = useState<string | null>(() => {
    try {
      return loadDailyOverride(window.localStorage, user.uid, Date.now(), undefined, timeZone, !timeZoneReady);
    } catch {
      return null;
    }
  });
  // PG-10: re-read the day's choice when the profile's zone arrives or changes (the screen is not remounted).
  useEffect(() => {
    try {
      setOverrideGoalId(loadDailyOverride(window.localStorage, user.uid, Date.now(), undefined, timeZone, !timeZoneReady));
    } catch {
      // localStorage 접근 실패 시 그대로 둔다.
    }
  }, [user.uid, timeZone, timeZoneReady]);
  const chooseOverrideGoal = (goalId: string | null) => {
    setOverrideGoalId(goalId);
    try {
      saveDailyOverride(window.localStorage, user.uid, Date.now(), goalId, timeZone);
    } catch {
      // localStorage 접근 실패 시 상태만 갱신한다.
    }
  };
  const [trackPickerMode, setTrackPickerMode] = useState<TrackPickerMode | null>(null);
  const [lessonChangeGoal, setLessonChangeGoal] = useState<GoalData | null>(null);
  const lectureCardRef = useRef<HTMLDivElement>(null);
  const goalsSectionRef = useRef<HTMLDivElement>(null);

  // Compute goal for today based on plan.weeklyPattern
  const currentPattern = userPlan?.weeklyPattern || DEFAULT_WEEKLY_PATTERN;
  const dayAssignedGoals = currentPattern[currentDayKey] || [];
  const isPlanReviewDay = dayAssignedGoals.length === 0;
  // PG-13: an empty day is the review day, so there is no routine-goal fallback to reach.
  const routineGoalId = isPlanReviewDay ? null : dayAssignedGoals[0];

  // Resolved today goal ID (manual override if present in goals > plan assigned goal > fallback to default routine)
  const overrideGoal = overrideGoalId ? goals.find((g) => g.id === overrideGoalId) : undefined;
  const activeOverrideGoalId = overrideGoal ? overrideGoal.id : null;
  const resolvedGoalId = activeOverrideGoalId || routineGoalId;
  const todayGoal = resolvedGoalId ? goals.find((g) => g.id === resolvedGoalId) : null;
  // PG-01: a finished track has no "next lesson"; the card offers restart / another track instead
  // of waiting for a lesson that does not exist.
  const todayTrackComplete = Boolean(todayGoal && isTrackComplete(todayGoal));
  const currentLesson = todayTrackComplete
    ? undefined
    : todayGoal?.lessons.find((l) => l.index === (todayGoal.nextLessonIndex || 1));
  const [restartingGoalId, setRestartingGoalId] = useState<string | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  // The one allowed way for progress to go back (see lessonPace.ts: progress never moves backwards
  // on its own): the learner pressing 「1과부터 다시 시작」 themselves.
  const handleRestartTrack = async (goalId: string) => {
    if (!onRestartTrack || goalsSyncing || restartingGoalId) return;
    setRestartingGoalId(goalId);
    setRestartError(null);
    try {
      await onRestartTrack(goalId);
    } catch (err) {
      setRestartError(friendlyError(err, "다시 시작하지 못했어요. 잠시 뒤 다시 눌러 주세요."));
    } finally {
      setRestartingGoalId(null);
    }
  };
  const trackOptionsResult = buildTrackOptions({
    goals,
    routineGoalId,
    overrideGoalId: activeOverrideGoalId,
    isPlanReviewDay,
  });

  const handleLessonChange = async (goalId: string, newLessonIndex: number) => {
    // PG-15: throw instead of returning, so the sheet shows the error and stays open rather than
    // closing as if the change was saved.
    if (goalsSyncing) throw new Error("최신 진도를 확인하는 중이에요. 잠시 뒤 다시 눌러 주세요.");
    await onUpdateGoalProgress(goalId, newLessonIndex);
  };

  const handleLectureAutoOpenHandled = () => {
    if (focus !== "lecture") return;
    requestAnimationFrame(() => {
      lectureCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    onFocusHandled?.();
  };

// B-9 Requirement 2: OPIc 시험 날짜(deadline) 1~2주 전 모의고사 배치 자동 제안 (승인 전엔 plan/goals 미반영)
async function checkOpicDeadlineMockProposal(userId: string, currentGoals: GoalData[], plan: UserPlanData) {
  const opicGoal = currentGoals.find((g) => g.id === "opic" || g.type === "opic");
  const deadline = opicGoal?.deadline;
  if (!opicGoal || !deadline) return;

  // NEW-06: a pure KST calendar-date difference (no UTC-midnight vs "now + 9h" mix).
  const diffDays = diffDaysKst(deadline, Date.now());
  const examDay = deadlineKstDay(deadline);

  // 시험 1~2주 전 구간 (7일 ~ 14일 전)
  if (examDay && isInOpicMockWindow(diffDays)) {
    // Two mounts at once (or a quick remount) must not both pass the duplicate check.
    const inFlightKey = `${userId}:${opicMockSystemKey(deadline)}`;
    if (opicMockInFlight.has(inFlightKey)) return;
    opicMockInFlight.add(inFlightKey);
    try {
      const existingChanges = await getPlanChanges(userId);
      // PG-04: one proposal per exam (systemKey), whatever its text or state.
      const alreadyProposed = existingChanges.some(
        (c) => !c.qaPreview && hasOpicMockProposal([c], deadline)
      );
      if (!alreadyProposed) {
        // Propose placing mock exam (14과) into Mon & Sat OPIc slots
        await createPlanChange(userId, {
          requestedText: `OPIc 시험일(${examDay}) D-${diffDays} 대비 1~2주 전 실전 모의고사 집중 배치 제안`,
          summary: `OPIc 시험(${examDay}) 대비 실전 모의고사(14과) 집중 배치`,
          before: {
            plan: { weeklyPattern: plan.weeklyPattern, minutesPerDay: plan.minutesPerDay },
            goals: { opic: { nextLessonIndex: opicGoal.nextLessonIndex, deadline, status: opicGoal.status } },
          },
          after: {
            plan: {
              weeklyPattern: {
                ...plan.weeklyPattern,
                mon: ["opic"],
                sat: ["opic"],
              },
            },
            goals: {
              opic: {
                nextLessonIndex: 14, // 14과: 실전 모의고사
                deadline: deadline,
                status: "active",
              },
            },
          },
          status: "proposed", // MUST be proposed, NOT applied until approved
          at: new Date().toISOString(),
          // The app, not the coach, makes this one: it has no 10-minute reply window and stays
          // approvable until the exam day.
          source: "system",
          systemKey: opicMockSystemKey(deadline),
          expiresAt: examDay,
        });
      }
    } catch (e) {
      console.warn("[HomeScreen] checkOpicDeadlineMockProposal error:", e);
    } finally {
      opicMockInFlight.delete(inFlightKey);
    }
  }
}

  const handleTrackPick = (goalId: string | null) => {
    const action = resolveTrackPick({ mode: trackPickerMode ?? "switchTrack", pickedGoalId: goalId, goals });
    if (action.type === "none") return;
    chooseOverrideGoal(action.goalId);
    if (action.type === "startCall" && !goalsSyncing) {
      const g = goals.find((x) => x.id === action.goalId);
      if (g) onStartCall(g, action.lessonIndex);
    }
  };

  return (
    <div className="min-h-screen bg-[#0F141C] text-slate-100 flex flex-col">
      {/* Top Navigation */}
      <header className="border-b border-slate-800 bg-[#161D2A]/80 backdrop-blur-md sticky top-0 z-30">
        <div className="max-w-5xl mx-auto px-4 py-3.5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center font-black text-sm">
              1C
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold text-sm text-white tracking-tight">One Call English</span>
                {devMode && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/20 font-medium">
                    개발자 모드
                  </span>
                )}
              </div>
              {devMode && (
                <p className="text-[11px] text-slate-400 font-mono truncate max-w-[200px] sm:max-w-none">
                  {user.email}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* B-9 AI Coach Entry Point in Header */}
            <button
              onClick={() => setShowCoachModal(true)}
              className="p-2 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-300 font-bold transition-all cursor-pointer flex items-center gap-1.5 text-xs shadow-sm shadow-amber-500/10 active:scale-95"
              title="AI 전담 학습 코치"
            >
              <Sparkles className="w-4 h-4 text-amber-400" />
              <span>AI 코치</span>
            </button>
            <button
              onClick={onOpenSettings}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 hover:text-white transition-colors cursor-pointer flex items-center gap-1.5 text-xs"
              title="설정"
            >
              <Settings className="w-4 h-4 text-amber-400" />
              <span className="hidden sm:inline">설정</span>
            </button>
            <button
              onClick={onLogout}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 transition-colors cursor-pointer"
              title="로그아웃"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-5xl mx-auto px-4 py-6 w-full flex-1 space-y-6">
        {unfinishedCount > 0 && onOpenUnfinished && (
          <button
            type="button"
            data-testid="unfinished-call-pill"
            onClick={onOpenUnfinished}
            className="w-full px-4 py-3 rounded-2xl bg-amber-500 text-slate-950 text-sm font-bold shadow-lg shadow-amber-500/10 cursor-pointer text-left"
          >
            끝나지 않은 통화 {unfinishedCount}개 · 복기하기
          </button>
        )}
        {/* B-9 Requirement 5: 쉰 날 배너 — usage days(KST) 기준, 오늘 포함 2일 이상 미학습일 때만 */}
        {restDays !== null && userSettings?.coachNudges?.includes("absence2d") && (
          <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-amber-500/20 via-[#1F2737] to-[#161D2A] border border-amber-500/40 text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
            <div className="flex items-center gap-3.5">
              <div className="w-10 h-10 rounded-2xl bg-amber-500/20 border border-amber-500/40 text-amber-400 flex items-center justify-center shrink-0">
                <Flame className="w-6 h-6 text-amber-400" />
              </div>
              <div>
                <p className="text-sm font-extrabold text-white">{restBannerTitle(restDays)}</p>
                <p className="text-xs text-amber-300/80 mt-0.5">부담 없이 5분만 대화해도 학습 리듬이 자연스럽게 회복돼요.</p>
              </div>
            </div>
            {todayGoal && currentLesson && (
              <button
                type="button"
                disabled={goalsSyncing}
                onClick={() => onStartCall(todayGoal, currentLesson.index)}
                className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-60 disabled:cursor-not-allowed text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 shadow-md shadow-amber-500/20 cursor-pointer active:scale-95 shrink-0"
              >
                {goalsSyncing ? (
                  <>
                    <Loader2 className={goalsSyncFailed ? "w-4 h-4" : "w-4 h-4 animate-spin"} />
                    <span>{goalsSyncFailed ? "진도 확인 필요" : "진도 확인 중…"}</span>
                  </>
                ) : (
                  <>
                    <PhoneCall className="w-4 h-4" />
                    <span>오늘 수업 시작</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}
        {/* 오늘 할 것: ① 오늘 수업 통화 → ② 오늘 아침 강의 → ③ 복습 퀴즈 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-sm font-bold text-white shrink-0">오늘 할 것</h2>
            {goalsSyncing && !goalsSyncFailed && (
              <span
                data-testid="goals-syncing"
                className="text-xs text-slate-400 truncate"
              >
                최신 진도를 확인하고 있어요…
              </span>
            )}
            {goalsSyncFailed && (
              <span className="flex items-center gap-2 min-w-0">
                <span
                  data-testid="goals-sync-failed"
                  className="text-xs text-rose-300 truncate"
                >
                  최신 진도를 확인하지 못했어요
                </span>
                <button
                  type="button"
                  data-testid="goals-sync-retry"
                  onClick={() => onRetryGoalsSync?.()}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 font-semibold cursor-pointer shrink-0"
                >
                  다시 확인
                </button>
              </span>
            )}
          </div>
          {streakDays !== null && (
            <span className="text-xs text-amber-300/90 font-semibold flex items-center gap-1 shrink-0">
              <Flame className="w-3.5 h-3.5 text-amber-400" />
              <span>연속 학습 {streakDays}일</span>
            </span>
          )}
        </div>
        {/* Today's Class Card (오늘 수업 카드) */}
        <section className="bg-gradient-to-br from-[#161D2A] via-[#151C28] to-[#121824] border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-xl relative overflow-hidden">
          <div className="absolute top-0 right-0 w-64 h-64 bg-amber-500/5 rounded-full blur-3xl pointer-events-none" />

          <div className="flex flex-wrap items-center justify-between gap-2 mb-4 relative z-10">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-400 text-xs font-bold">
              <Sparkles className="w-3.5 h-3.5" />
              <span>오늘의 추천 수업 카드</span>
            </div>
            <div className="text-xs text-slate-400 font-mono">
              {todayRoutine.dayName} {userPlan ? "맞춤 계획 루틴" : "루틴"}
            </div>
          </div>

          {isPlanReviewDay && !activeOverrideGoalId ? (
            <div className="relative z-10 py-6 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center mx-auto">
                <Calendar className="w-6 h-6" />
              </div>
              <h2 className="text-xl font-bold text-white">한 주 복기 및 실수 점검일 (주간 복기)</h2>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                새로운 진도 대신 이번 주에 기록된 실수와 주요 핵심 표현들을 복습하고 다음 주 학습을 준비합니다.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowQuizModal(true)}
                  disabled={view.kind !== "counts" || !view.canQuiz}
                  className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 text-xs font-black transition-colors cursor-pointer"
                >
                  오늘 퀴즈
                </button>
                <button
                  type="button"
                  onClick={() =>
                    lectureCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
                  }
                  className="px-4 py-2 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 text-xs font-bold transition-colors cursor-pointer"
                >
                  오늘 강의
                </button>
                <button
                  type="button"
                  disabled={goalsSyncing}
                  onClick={() => setTrackPickerMode("startCall")}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 hover:text-white border border-slate-700 text-xs font-semibold transition-colors cursor-pointer"
                >
                  트랙 골라 통화
                </button>
              </div>
              <button
                type="button"
                data-testid="today-card-coach-link"
                onClick={() => setShowCoachModal(true)}
                className="min-h-[44px] px-1 text-[11px] text-slate-400 underline hover:text-white cursor-pointer"
              >
                코치와 대화하기
              </button>
            </div>
          ) : todayGoal && todayTrackComplete ? (
            <div data-testid="track-complete-card" className="relative z-10 py-4 text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-xl font-bold text-white">트랙 완료 · {todayGoal.title}</h2>
                <p className="text-xs text-slate-400 max-w-md mx-auto">
                  이 트랙의 {todayGoal.lessons.length}개 과를 모두 마쳤어요. 1과부터 다시 해도 되고, 다른 트랙으로 오늘 수업을 이어 가도 돼요.
                </p>
              </div>
              {restartError && (
                <p role="alert" className="text-xs text-rose-300">
                  {restartError}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={goalsSyncing || !onRestartTrack || restartingGoalId !== null}
                  onClick={() => handleRestartTrack(todayGoal.id)}
                  className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 text-xs font-black transition-colors cursor-pointer"
                >
                  {restartingGoalId === todayGoal.id ? "다시 시작하는 중…" : "1과부터 다시 시작"}
                </button>
                <button
                  type="button"
                  onClick={() => setTrackPickerMode("switchTrack")}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 hover:text-white border border-slate-700 text-xs font-semibold transition-colors cursor-pointer"
                >
                  다른 트랙 선택
                </button>
              </div>
            </div>
          ) : todayGoal && currentLesson ? (
            <div className="relative z-10 space-y-5">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-slate-400 text-xs font-medium mb-1">
                  <button
                    type="button"
                    onClick={() => setTrackPickerMode("switchTrack")}
                    className="inline-flex items-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 hover:text-amber-200 text-xs font-bold transition-colors cursor-pointer"
                  >
                    <span>트랙: {todayGoal.title}</span>
                    <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                  </button>
                  <span>총 {todayGoal.lessons.length}개 과 중 {currentLesson.index}번째</span>
                  {activeOverrideGoalId && (
                    <button
                      type="button"
                      onClick={() => chooseOverrideGoal(null)}
                      className="ml-1 min-h-[44px] px-1 text-[11px] text-slate-400 underline hover:text-white cursor-pointer"
                    >
                      오늘 루틴으로 되돌리기
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mb-2">
                  트랙 바꾸기 · 위 트랙 버튼을 눌러 바로 바꿀 수 있어요
                </p>
                <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
                  {currentLesson.index}과. {currentLesson.title}
                </h2>
                <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                  {todayGoal.why}
                </p>
              </div>

              {/* Lesson picker & prompt preview */}
              <div className="p-4 rounded-2xl bg-slate-900/60 border border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center justify-between sm:justify-start gap-3">
                  <div>
                    <span className="text-[11px] text-slate-400 font-medium block">현재 진도</span>
                    <span className="text-xs font-semibold text-slate-200">
                      {currentLesson.index}과. {currentLesson.title}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={goalsSyncing}
                    onClick={() => setLessonChangeGoal(todayGoal)}
                    className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 hover:text-white text-xs font-semibold transition-colors cursor-pointer border border-slate-700/60 shrink-0"
                  >
                    진도 바꾸기
                  </button>
                </div>

                {devMode && (
                <button
                  type="button"
                  disabled={goalsSyncing}
                  onClick={() => {
                    setSelectedPromptGoal(todayGoal);
                    setShowPromptModal(true);
                  }}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed text-slate-300 hover:text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer border border-slate-700/50"
                >
                  <FileText className="w-3.5 h-3.5 text-amber-400" />
                  <span>원문 튜터 프롬프트 확인</span>
                </button>
                )}
              </div>

              {/* Start Call CTA (B-2 requirement) */}
              <button
                type="button"
                disabled={goalsSyncing}
                onClick={() => onStartCall(todayGoal, currentLesson.index)}
                className="w-full py-4 px-6 rounded-2xl bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 disabled:opacity-60 disabled:cursor-not-allowed text-slate-950 font-black text-sm tracking-tight flex items-center justify-center gap-2.5 shadow-xl shadow-amber-500/20 transition-all cursor-pointer active:scale-98"
              >
                {goalsSyncing ? (
                  <>
                    <Loader2 className={goalsSyncFailed ? "w-5 h-5" : "w-5 h-5 animate-spin"} />
                    <span>{goalsSyncFailed ? "최신 진도를 확인한 뒤 시작할 수 있어요" : "진도 확인 중…"}</span>
                  </>
                ) : (
                  <>
                    <PhoneCall className="w-5 h-5" />
                    <span>오늘 수업 통화 시작하기 ({currentLesson.index}과: {currentLesson.title})</span>
                  </>
                )}
              </button>
              <button
                type="button"
                data-testid="today-card-coach-link"
                onClick={() => setShowCoachModal(true)}
                className="mx-auto block min-h-[44px] px-1 text-[11px] text-slate-400 underline hover:text-white cursor-pointer"
              >
                코치와 대화하기
              </button>

              {/* Status info (developer only) */}
              {devMode && (
              <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs border-t border-slate-800/70 text-slate-400">
                <div className="flex items-center gap-2">
                  <CheckCircle className="w-4 h-4 text-emerald-400" />
                  <span>B-2 통화 엔진: gemini-3.8-live · 세션 재개 & 컨텍스트 압축 준비 완료</span>
                </div>
                <div className="text-[11px] text-slate-500 font-mono">
                  GoAway 자동 재연결 지원
                </div>
              </div>
              )}
            </div>
          ) : (
            <div className="text-center py-6 text-slate-400 text-sm">
              목표 데이터를 불러오는 중입니다...
            </div>
          )}
        </section>

        {/* B-7 Morning Lecture Card (오늘 아침 강의) */}
        <div ref={lectureCardRef}>
          <MorningLectureCard
            user={user}
            autoOpen={focus === "lecture"}
            onAutoOpenHandled={focus === "lecture" ? handleLectureAutoOpenHandled : undefined}
            onOpenQuiz={async () => {
              await loadMistakes("mount");
              setShowQuizModal(true);
            }}
            onLectureCompleted={() => loadMistakes("changed")}
          />
        </div>

        {/* B-5 Spaced Repetition & Due Mistakes Card (간격 반복 & 오늘 복습) */}
        <section className="bg-[#161D2A] border border-slate-800 rounded-2xl p-4 sm:p-5 shadow-lg space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center shrink-0">
                <GraduationCap className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-amber-400">복습 & 퀴즈</span>
                  {view.kind === "counts" && (
                    <>
                      <span className="text-[11px] text-slate-400">
                        보류 {view.deferred}개 · 오늘 복습 대상 {view.reviewing}개
                      </span>
                      {view.refreshing && (
                        <Loader2 className="w-3 h-3 animate-spin text-slate-400" />
                      )}
                    </>
                  )}
                </div>
                {view.kind === "loading" ? (
                  <div data-testid="review-card-loading" className="mt-1.5 space-y-1.5">
                    <div className="flex items-center gap-1.5 text-xs text-slate-400">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                      <span>복습 목록 확인 중…</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="h-6 w-24 rounded-md bg-slate-800 animate-pulse" />
                      <div className="h-6 w-24 rounded-md bg-slate-800 animate-pulse" />
                    </div>
                  </div>
                ) : view.kind === "error" ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <span className="text-xs text-rose-300">복습 목록을 불러오지 못했어요</span>
                    <button
                      type="button"
                      data-testid="review-card-retry"
                      onClick={() => void loadMistakes("mount")}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold border border-slate-700 cursor-pointer"
                    >
                      다시 시도
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-3 sm:gap-4 mt-1">
                    <div className="text-xl sm:text-2xl font-black text-white flex items-center gap-1.5">
                      <span>오늘 복습</span>
                      <span className="text-amber-400 font-mono underline decoration-amber-400/30">
                        {view.dueCount}개
                      </span>
                    </div>
                    <div className="text-xl sm:text-2xl font-black text-white flex items-center gap-1.5 border-l border-slate-700/80 pl-3 sm:pl-4">
                      <span>오늘 퀴즈</span>
                      <span className="text-emerald-400 font-mono">
                        {view.quizCount}개
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
              <button
                onClick={() => setShowQuizModal(true)}
                disabled={view.kind !== "counts" || !view.canQuiz}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 text-xs font-black flex items-center gap-1.5 shadow-md shadow-amber-500/20 transition-all cursor-pointer active:scale-95"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>
                  {view.kind === "counts" ? `퀴즈 풀기 (${view.quizCount}개)` : "퀴즈 풀기"}
                </span>
              </button>
              <button
                onClick={() => setShowKeepImport(true)}
                className="px-3 py-2 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer border border-emerald-500/30"
              >
                <span>Keep 가져오기</span>
              </button>
              {devMode && (<>
              <button
                onClick={() => setShowSttBench(true)}
                className="px-3 py-2 rounded-xl bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer border border-violet-500/30"
              >
                <span>받아쓰기 품질 시험</span>
              </button>
              <button
                onClick={() => setShowDebugSection(!showDebugSection)}
                className="px-3 py-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer border border-slate-700/60"
              >
                <Wrench className="w-3.5 h-3.5 text-amber-400" />
                <span>{showDebugSection ? "디버그 닫기" : "임시 디버그"}</span>
              </button>
              </>)}
            </div>
          </div>

          {/* Toast feedback for debug advance */}
          {debugToast && (
            <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2 animate-in fade-in duration-200">
              <CheckCircle2 className="w-4 h-4 text-amber-400 shrink-0" />
              <span>{debugToast}</span>
            </div>
          )}

          {/* Temporary Debug Tool (B-5 requirement 2): "이 실수 강의 들었음 처리" */}
          {devMode && showDebugSection && (
            <div className="pt-3 border-t border-slate-800/80 space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-semibold text-amber-300 flex items-center gap-1.5">
                  <Wrench className="w-3.5 h-3.5 text-amber-400" />
                  <span>간격 반복 단계 진행 시뮬레이터 (1→3→7→14→deferred)</span>
                </span>
                <span className="text-[11px] font-mono">
                  {mistakeState.status === "ready"
                    ? `총 ${allMistakes.length}개 보관`
                    : mistakeState.status === "error"
                    ? "불러오지 못했어요"
                    : "확인 중…"}
                </span>
              </div>

              {mistakeState.status !== "ready" ? (
                <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 text-center text-xs text-slate-400">
                  {mistakeState.status === "error" ? "불러오지 못했어요" : "확인 중…"}
                </div>
              ) : allMistakes.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 text-center text-xs text-slate-400">
                  아직 등록된 실수가 없습니다. 통화 완료 후 복기를 생성하면 1일차 reviewing으로 자동 등록됩니다.
                </div>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {allMistakes.map((m) => {
                    const isAdvancing = advancingId === m.id;
                    const isGraduated = m.status === "graduated";
                    const isDeferred = m.status === "deferred";

                    return (
                      <div
                        key={m.id}
                        className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 transition-all ${
                          isDeferred
                            ? "bg-purple-950/20 border-purple-800/40"
                            : isGraduated
                            ? "bg-emerald-950/15 border-emerald-800/30 opacity-75"
                            : "bg-slate-900/60 border-slate-800"
                        }`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-mono text-red-300 font-semibold line-through decoration-red-400/50 truncate max-w-[200px] sm:max-w-none">
                              "{m.myPhrase}"
                            </span>
                            <ArrowRight className="w-3 h-3 text-slate-500 shrink-0" />
                            <span className="text-emerald-300 font-semibold truncate max-w-[200px] sm:max-w-none">
                              "{m.naturalPhrase}"
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            {/* Status badge */}
                            <span
                              className={`px-2 py-0.5 rounded-full font-bold font-mono text-[10px] border ${
                                isDeferred
                                  ? "bg-purple-500/20 border-purple-500/40 text-purple-300"
                                  : isGraduated
                                  ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                                  : "bg-amber-500/15 border-amber-500/30 text-amber-300"
                              }`}
                            >
                              {isDeferred
                                ? "보류 (deferred)"
                                : isGraduated
                                ? "졸업 (graduated)"
                                : `복습 중 (${m.stage || 1}일차)`}
                            </span>

                            {/* Next review date */}
                            {m.nextReviewAt && !isGraduated && (
                              <span className="text-slate-400 flex items-center gap-1 font-mono text-[10px]">
                                <Clock className="w-3 h-3 text-slate-500" />
                                <span>다음 복습: {m.nextReviewAt}</span>
                              </span>
                            )}

                            {isGraduated && m.graduatedReason && (
                              <span className="text-[10px] text-emerald-400 font-mono">
                                ({m.graduatedReason === "call_used_correctly" ? "통화에서 맞게 발화하여 졸업" : "퀴즈 통과 졸업"})
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Debug Action Button: "이 실수 강의 들었음 처리" */}
                        {!isGraduated && m.id && (
                          <button
                            onClick={() => handleAdvanceMistake(m.id!, m.myPhrase)}
                            disabled={isAdvancing}
                            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-bold text-xs shrink-0 flex items-center justify-center gap-1 transition-all cursor-pointer shadow-sm active:scale-95"
                            title="B-7 아침 강의 수강을 가상으로 시뮬레이션하여 1->3->7->14->deferred 로 전진합니다"
                          >
                            {isAdvancing ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            <span>이 실수 강의 들었음 처리</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        <MistakeClustersCard clusters={mistakeClusters} mistakes={allMistakes} />

        {/* 나머지는 접어 둠 */}
        <section className="border border-slate-800 rounded-2xl">
          <button
            onClick={() => setShowMore((v) => !v)}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-semibold text-slate-300 hover:text-white cursor-pointer"
          >
            <span>더 보기 · 주간 루틴 · 트랙 바꾸기 · 코치 소개</span>
            <ChevronRight className={`w-4 h-4 transition-transform ${showMore ? "rotate-90" : ""}`} />
          </button>
          <div className={showMore ? "p-4 pt-0 space-y-6" : "hidden"}>
        {/* B-9 AI Coach Card */}
        <section className="bg-gradient-to-r from-amber-500/10 via-[#161D2A] to-[#161D2A] border border-amber-500/30 rounded-2xl p-4 sm:p-5 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl bg-amber-500/20 border border-amber-500/40 text-amber-400 flex items-center justify-center shrink-0">
              <Sparkles className="w-6 h-6 text-amber-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-amber-400 uppercase tracking-wider">AI 전담 코치</span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">스케줄 & 목표 자동화</span>
              </div>
              <h4 className="text-sm font-bold text-white mt-0.5">"다음 주 출장이야", "시험일 잡혔어"</h4>
              <p className="text-xs text-slate-400 mt-0.5">자연스럽게 말하면 코치가 계획 변경 카드를 제안하고, 승인 시에만 안전하게 반영합니다.</p>
            </div>
          </div>
          <button
            onClick={() => setShowCoachModal(true)}
            className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5 shadow-md shadow-amber-500/20 transition-all cursor-pointer active:scale-95 shrink-0"
          >
            <MessageSquare className="w-4 h-4" />
            <span>코치와 대화하기</span>
          </button>
        </section>

        {/* Weekly Routine Bar (B-9) */}
        <section className="bg-[#161D2A] border border-slate-800 rounded-2xl p-4 sm:p-5 shadow-lg">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
              <Calendar className="w-4 h-4 text-amber-400" />
              <span>요일별 집중 루틴 {userPlan ? "(맞춤 계획 반영)" : ""}</span>
            </div>
            <span className="text-[11px] text-slate-400">
              오늘: <strong className="text-amber-400">{todayRoutine.dayName}</strong> ({isPlanReviewDay ? "주간 복기" : (todayGoal?.title || todayRoutine.title)})
            </span>
          </div>

          <div className="grid grid-cols-7 gap-1.5 sm:gap-2">
            {[
              { key: "mon" as const, short: "월" },
              { key: "tue" as const, short: "화" },
              { key: "wed" as const, short: "수" },
              { key: "thu" as const, short: "목" },
              { key: "fri" as const, short: "금" },
              { key: "sat" as const, short: "토" },
              { key: "sun" as const, short: "일" },
            ].map(({ key, short }) => {
              const isToday = key === currentDayKey;
              const gIds = currentPattern[key] || [];
              const isRev = gIds.length === 0;
              const matched = gIds[0] ? goals.find((item) => item.id === gIds[0]) : null;

              return (
                <div
                  key={key}
                  className={`p-2 sm:p-2.5 rounded-xl border text-center transition-all ${
                    isToday
                      ? "bg-amber-500/15 border-amber-500/40 text-white ring-1 ring-amber-500/30"
                      : "bg-slate-900/40 border-slate-800/70 text-slate-400"
                  }`}
                >
                  <div className={`text-[10px] font-bold uppercase mb-1 ${isToday ? "text-amber-400" : "text-slate-500"}`}>
                    {short}
                  </div>
                  <div className="text-[11px] font-semibold truncate leading-tight">
                    {isRev ? "주간 복기" : (matched ? matched.title.split(" ")[0] : gIds[0] || "-")}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* 4 Goals Overview (전체 4대 목표 현황) */}
        <div ref={goalsSectionRef}>
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-amber-400" />
              <span>4대 집중 트랙 현황</span>
            </h3>
            <span className="text-[11px] text-slate-400">다른 트랙으로 하고 싶으면 바꾸기를 누르세요</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {goals.map((goal) => {
              const nextIdx = goal.nextLessonIndex || 1;
              const lessonItem = goal.lessons.find((l) => l.index === nextIdx);

              return (
                <div
                  key={goal.id}
                  className="bg-[#161D2A] border border-slate-800 rounded-2xl p-5 hover:border-slate-700 transition-all flex flex-col justify-between"
                >
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-bold text-white text-sm">{goal.title}</span>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-amber-400 border border-slate-700">
                        다음: {nextIdx}과
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mb-3">{goal.why}</p>

                    <div className="p-2.5 rounded-xl bg-slate-900/60 border border-slate-800/70 mb-3">
                      <span className="text-[10px] text-slate-500 uppercase tracking-wider block font-semibold">
                        NEXT LESSON
                      </span>
                      <p className="text-xs font-semibold text-slate-200 truncate mt-0.5">
                        {lessonItem ? `${lessonItem.index}과. ${lessonItem.title}` : `${nextIdx}과`}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2 pt-2 border-t border-slate-800/60">
                    <div className="flex items-center justify-between text-xs gap-2">
                      <button
                        type="button"
                        disabled={goalsSyncing}
                        onClick={() => setLessonChangeGoal(goal)}
                        className="px-3 py-1.5 rounded-lg bg-[#121824] hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-xs text-slate-200 hover:text-white font-semibold transition-colors cursor-pointer"
                      >
                        진도 바꾸기
                      </button>

                      {devMode && (
                      <button
                        type="button"
                        disabled={goalsSyncing}
                        onClick={() => {
                          setSelectedPromptGoal(goal);
                          setShowPromptModal(true);
                        }}
                        className="text-amber-400 hover:text-amber-300 disabled:opacity-40 disabled:cursor-not-allowed font-semibold text-[11px] flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <span>프롬프트 원문</span>
                        <ChevronRight className="w-3 h-3" />
                      </button>
                      )}
                    </div>

                    {todayGoal?.id === goal.id ? (
                      <div className="w-full py-2 text-center text-[11px] text-amber-400 font-semibold">오늘 수업으로 선택됨</div>
                    ) : (
                      <button
                        onClick={() => {
                          chooseOverrideGoal(goal.id);
                          window.scrollTo({ top: 0, behavior: "smooth" });
                        }}
                        className="w-full py-2 px-3 rounded-xl text-slate-400 hover:text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer border border-slate-800 hover:border-slate-600"
                      >
                        <span>이 트랙으로 바꾸기</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        </div>
          </div>
        </section>
      </main>

      {/* Tutor Prompt Viewer Modal */}
      {devMode && showPromptModal && selectedPromptGoal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-3xl bg-[#161D2A] border border-slate-800 rounded-2xl shadow-2xl flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-white text-base">
                  [{selectedPromptGoal.title}] 튜터 프롬프트
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  부록의 원문 그대로 보존되며, 설정된 사용자 변수 치환 상태를 미리 볼 수 있습니다.
                </p>
              </div>
              <button
                onClick={() => setShowPromptModal(false)}
                className="text-slate-400 hover:text-white text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 cursor-pointer"
              >
                닫기
              </button>
            </div>

            <div className="px-5 py-2.5 bg-slate-900/60 border-b border-slate-800 flex items-center gap-2">
              <button
                onClick={() => setPromptViewMode("hydrated")}
                className={`px-3 py-1 text-xs rounded-lg font-medium cursor-pointer transition-colors ${
                  promptViewMode === "hydrated"
                    ? "bg-amber-500 text-slate-950 font-bold"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                변수 치환본 (Hydrated)
              </button>
              <button
                onClick={() => setPromptViewMode("raw")}
                className={`px-3 py-1 text-xs rounded-lg font-medium cursor-pointer transition-colors ${
                  promptViewMode === "raw"
                    ? "bg-amber-500 text-slate-950 font-bold"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                부록 원본 (Raw)
              </button>
            </div>

            <div className="p-6 overflow-y-auto flex-1 font-mono text-xs leading-relaxed text-slate-300 whitespace-pre-wrap select-text bg-[#0F141C]">
              {promptViewMode === "raw"
                ? selectedPromptGoal.tutorPrompt
                : hydrateTutorPrompt(selectedPromptGoal.tutorPrompt, placeholders, selectedPromptGoal.id)}
            </div>
          </div>
        </div>
      )}

      {/* 1-F STT quality benchmark */}
      {devMode && showSttBench && <SttBenchmarkModal user={user} onClose={() => setShowSttBench(false)} />}

      {/* B-10 Keep import */}
      {showKeepImport && (
        <KeepImportModal
          user={user}
          onClose={() => setShowKeepImport(false)}
          onSaved={() => loadMistakes("changed")}
        />
      )}

      {/* B-6 Spaced Repetition Quiz Modal */}
      {showQuizModal && (
        <QuizModal
          user={user}
          dueMistakes={dueMistakes}
          isOpen={showQuizModal}
          onClose={() => setShowQuizModal(false)}
          onFinished={() => {
            loadMistakes("changed");
          }}
        />
      )}

      {/* Lesson Change Confirmation Sheet */}
      {lessonChangeGoal && (
        <LessonChangeSheet
          goal={lessonChangeGoal}
          currentIndex={lessonChangeGoal.nextLessonIndex || 1}
          onConfirm={(newLessonIndex) => handleLessonChange(lessonChangeGoal.id, newLessonIndex)}
          onClose={() => setLessonChangeGoal(null)}
        />
      )}

      {/* Quick Track Picker Sheet */}
      {trackPickerMode && (
        <TrackPickerSheet
          mode={trackPickerMode}
          options={trackOptionsResult.options}
          isPlanReviewDay={isPlanReviewDay}
          reviewDaySelected={trackOptionsResult.reviewDaySelected}
          onSelect={handleTrackPick}
          onClose={() => setTrackPickerMode(null)}
        />
      )}

      {/* B-9 AI Coach Modal */}
      {showCoachModal && (
        <CoachModal
          userId={user.uid}
          isOpen={showCoachModal}
          onClose={() => setShowCoachModal(false)}
          goals={goals}
          timeZone={timeZone}
          onPlanUpdated={async () => {
            await Promise.all([loadPlanAndSettings(), onGoalsChanged?.()]);
          }}
        />
      )}
    </div>
  );
};
