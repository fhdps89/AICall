import React, { useState, useEffect, useRef } from "react";
import { useDevMode, setDevMode } from "../../data/devMode";
import {
  X,
  Save,
  Sliders,
  Cpu,
  Shield,
  RefreshCw,
  FileAudio,
  Play,
  HardDrive,
  CheckCircle2,
  AlertCircle,
  Trash2,
} from "lucide-react";
import { PromptPlaceholders } from "../../data/promptCustomizer";
import { CURRENT_MODEL_CONFIG } from "../../config/models";
import { collection, getDocs, query, orderBy, limit } from "firebase/firestore";
import { db } from "../../services/firebase/config";
import { SessionData, getUserSettings, saveUserSettings } from "../../services/firebase/db";
import {
  deletePendingChunks,
  getAllPendingChunks,
  LocalRecordingChunk,
  retryPendingUploadsDetailed,
} from "../../services/recording/chunkIndexedDb";
import {
  isPartialTranscribeEnabled,
  setPartialTranscribeEnabled,
} from "../../services/recording/partialTranscribeSetting";
import {
  isCascadePocEnabled,
  setCascadePocEnabled,
  getStoredPocTextVariant,
  setStoredPocTextVariant,
} from "../../services/settings/callEngineSetting";
import {
  isCorrectionMemoEnabled,
  setCorrectionMemoEnabled,
} from "../../services/settings/correctionMemoSetting";
import { ALLOWED_USER_EMAIL } from "../../services/firebase/auth";
import { friendlyError } from "../common/friendlyError";
import { FeedSettingsPanel } from "./FeedSettingsPanel";
import { UsagePanel } from "./UsagePanel";
import { GeminiKeyPanel } from "./GeminiKeyPanel";
import { VoicePanel } from "./VoicePanel";
import {
  ADVANCED_TOGGLE_TEXT,
  KEY_TAB_LABEL,
  PARTIAL_TRANSCRIBE_DESCRIPTION,
  CALL_ENGINE_POC_TITLE,
  CALL_ENGINE_POC_DESCRIPTION,
  POC_TEXT_VARIANT_TITLE,
  POC_TEXT_VARIANT_DESCRIPTION,
  POC_TEXT_VARIANT_OPTION_LABELS,
} from "./settingsText";
import {
  POC_STT_MODEL,
  POC_TEXT_VARIANTS,
  POC_TTS_MODEL,
  parsePocTextVariant,
  type PocTextVariant,
} from "../../config/cascadePoc";
import { Sparkles, Bell } from "lucide-react";
import { deviceTimeZone, normalizeTimeZone } from "../../data/timeZone";

const TIME_ZONE_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "Asia/Seoul", label: "한국 (Asia/Seoul)" },
  { value: "America/New_York", label: "필라델피아·미국 동부 (America/New_York)" },
  { value: "Australia/Sydney", label: "시드니 (Australia/Sydney)" },
];

/** The fixed choices plus the saved zone and this device's zone when they are something else. */
function timeZoneChoices(saved: string | undefined): Array<{ value: string; label: string }> {
  const list = [...TIME_ZONE_CHOICES];
  for (const extra of [normalizeTimeZone(saved), deviceTimeZone()]) {
    if (!list.some((c) => c.value === extra)) list.push({ value: extra, label: extra });
  }
  return list;
}

interface SettingsModalProps {
  userId?: string;
  isOpen: boolean;
  onClose: () => void;
  placeholders: PromptPlaceholders;
  onSavePlaceholders: (updated: PromptPlaceholders) => Promise<void>;
  onResetProgressRequest: () => void;
  /** Profile time zone (IANA) used for the weekday routine and "today" (PG-10); default Asia/Seoul. */
  timeZone?: string;
  onSaveTimeZone?: (timeZone: string) => Promise<void>;
}

type SettingsTabId = "prompts" | "voice" | "models" | "recordings" | "feed" | "usage" | "coach" | "geminiKey";

const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTabId; label: string; devOnly?: boolean }> = [
  { id: "prompts", label: "내 정보 입력" },
  { id: "voice", label: "AI 목소리" },
  { id: "models", label: "개발자: 모델·보안", devOnly: true },
  { id: "recordings", label: "녹음 보관함" },
  { id: "feed", label: "아침 강의 알림" },
  { id: "usage", label: "사용량·예상 비용" },
  { id: "coach", label: "코치 알림 (넛지)" },
  { id: "geminiKey", label: KEY_TAB_LABEL, devOnly: true },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  userId,
  isOpen,
  onClose,
  placeholders,
  onSavePlaceholders,
  onResetProgressRequest,
  timeZone,
  onSaveTimeZone,
}) => {
  const [formData, setFormData] = useState<PromptPlaceholders>(placeholders);
  const [saving, setSaving] = useState(false);
  const devMode = useDevMode();
  const [activeTab, setActiveTab] = useState<SettingsTabId>("prompts");
  const tabRefs = useRef<Partial<Record<SettingsTabId, HTMLButtonElement | null>>>({});
  const [coachNudges, setCoachNudges] = useState<string[]>(["weekly", "absence2d"]);
  const [enablePartialStt, setEnablePartialStt] = useState<boolean>(() =>
    isPartialTranscribeEnabled()
  );
  const [enableCorrectionMemo, setEnableCorrectionMemo] = useState<boolean>(() =>
    isCorrectionMemoEnabled()
  );
  const [enableCascadePoc, setEnableCascadePoc] = useState<boolean>(() => isCascadePocEnabled());
  const [pocTextVariant, setPocTextVariant] = useState<PocTextVariant>(() => getStoredPocTextVariant());
  const [sessionsList, setSessionsList] = useState<SessionData[]>([]);
  const [pendingLocalChunks, setPendingLocalChunks] = useState<LocalRecordingChunk[]>([]);
  const [loadingRecordings, setLoadingRecordings] = useState(false);
  const [retryingPending, setRetryingPending] = useState(false);
  const [deletingPending, setDeletingPending] = useState(false);
  const [pendingActionStatus, setPendingActionStatus] = useState<{
    message: string;
    isError: boolean;
  } | null>(null);

  // Show the latest saved values each time the modal opens
  useEffect(() => {
    if (isOpen) {
      setFormData(placeholders);
      setPendingActionStatus(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (userId) {
      getUserSettings(userId).then((s) => {
        if (Array.isArray(s.coachNudges)) {
          setCoachNudges(s.coachNudges);
        }
      });
    }
  }, [userId]);

  const handleToggleNudge = async (nudgeKey: string) => {
    const updated = coachNudges.includes(nudgeKey)
      ? coachNudges.filter((k) => k !== nudgeKey)
      : [...coachNudges, nudgeKey];
    setCoachNudges(updated);
    if (userId) {
      await saveUserSettings(userId, { coachNudges: updated }).catch((e) =>
        console.warn("[Settings] Save coachNudges error:", e)
      );
    }
  };

  // Fetch recordings when tab opened
  useEffect(() => {
    if (activeTab === "recordings" && userId) {
      setLoadingRecordings(true);
      Promise.all([
        (async () => {
          try {
            const snap = await getDocs(
              query(
                collection(db, "users", userId, "sessions"),
                orderBy("startedAt", "desc"),
                limit(10)
              )
            );
            return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
          } catch {
            return [];
          }
        })(),
        getAllPendingChunks(),
      ])
        .then(([sess, pending]) => {
          setSessionsList(sess);
          setPendingLocalChunks(pending);
        })
        .finally(() => setLoadingRecordings(false));
    }
  }, [activeTab, userId]);

  useEffect(() => {
    if (!isOpen) return;
    tabRefs.current[activeTab]?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [activeTab, isOpen]);

  // Must stay below every hook: returning before a hook changes the hook count when the
  // modal opens, and React then throws instead of showing the settings screen.
  if (!isOpen) return null;

  const pendingActionBusy = retryingPending || deletingPending;

  const handleRetryPendingNow = async () => {
    if (!userId || pendingActionBusy) return;
    setRetryingPending(true);
    setPendingActionStatus(null);
    try {
      const result = await retryPendingUploadsDetailed(userId, { force: true });
      const refreshed = await getAllPendingChunks();
      setPendingLocalChunks(refreshed);
      setPendingActionStatus({
        message: result.skipped
          ? "이미 다시 올리는 중이에요. 잠시 뒤 다시 확인해 주세요."
          : `${result.uploaded}개 올렸어요 / ${result.failed}개는 아직 못 올렸어요`,
        isError: false,
      });
    } catch (err) {
      setPendingActionStatus({
        message: `다시 올리기에 실패했어요: ${friendlyError(err)}`,
        isError: true,
      });
    } finally {
      setRetryingPending(false);
    }
  };

  const handleDeletePendingChunks = async () => {
    if (pendingActionBusy) return;
    const ids = new Set(pendingLocalChunks.map((c) => c.id));
    const count = ids.size;
    if (
      !window.confirm(
        `서버에 올라가지 않은 녹음 조각 ${count}개를 이 기기에서 지워요. 지운 조각은 되돌릴 수 없어요. 계속할까요?`
      )
    ) {
      return;
    }
    setDeletingPending(true);
    setPendingActionStatus(null);
    try {
      const deleted = await deletePendingChunks((c) => ids.has(c.id));
      const refreshed = await getAllPendingChunks();
      setPendingLocalChunks(refreshed);
      setPendingActionStatus({
        message: `남은 조각 ${deleted}개를 이 기기에서 지웠어요.`,
        isError: false,
      });
    } catch (err) {
      setPendingActionStatus({
        message: `조각을 지우지 못했어요: ${friendlyError(err)}`,
        isError: true,
      });
    } finally {
      setDeletingPending(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSavePlaceholders(formData);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-[#161D2A] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center">
              <Sliders className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">설정</h2>
              <p className="text-xs text-slate-400">내 정보와 학습 설정을 바꿀 수 있어요</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="닫기"
            onClick={onClose}
            className="w-8 h-8 rounded-lg bg-slate-800/80 text-slate-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex flex-nowrap shrink-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden border-b border-slate-800 px-5 bg-slate-900/40">
          {SETTINGS_TABS.filter((tab) => !tab.devOnly || devMode).map((tab) => (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`py-3 px-3 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                activeTab === tab.id
                  ? "border-amber-400 text-amber-300"
                  : "border-transparent text-slate-400 hover:text-slate-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto flex-1">
          {activeTab === "coach" ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
                <span className="font-bold flex items-center gap-1.5 mb-1">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  AI 코치 먼저 말 걸기 설정:
                </span>
                <p className="text-[11px] text-amber-300/80 leading-relaxed">
                  학습자가 꾸준히 통화를 이어갈 수 있도록 상황에 맞춰 홈 화면 배너나 주간 리뷰로 부드럽게 넛지를 제공합니다.
                </p>
              </div>

              <div className="space-y-3">
                <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-between">
                  <div className="pr-4">
                    <h4 className="text-xs font-bold text-white">일요일 주간 리뷰 알림{devMode && " (weekly)"}</h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">일요일 아침 강의의 코치 한마디를 한 주 성과와 격려 중심의 주간 리뷰 톤으로 생성합니다.</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={coachNudges.includes("weekly")}
                    onChange={() => handleToggleNudge("weekly")}
                    className="w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                  />
                </div>

                <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-between">
                  <div className="pr-4">
                    <h4 className="text-xs font-bold text-white">2일 연속 결석 알림{devMode && " (absence2d)"}</h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">한국시간 기준 어제와 그제 통화가 없으면 홈 상단에 가벼운 복귀 응원 배너를 노출합니다.</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={coachNudges.includes("absence2d")}
                    onChange={() => handleToggleNudge("absence2d")}
                    className="w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                  />
                </div>

                <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-between">
                  <div className="pr-4">
                    <h4 className="text-xs font-bold text-white">시험/목표 마감 4주 전 알림{devMode && " (deadline4w)"}</h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">OPIc 등 설정된 시험일 4주 전부터 홈 상단에 D-day 배너를 표시합니다. (기본 OFF)</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={coachNudges.includes("deadline4w")}
                    onChange={() => handleToggleNudge("deadline4w")}
                    className="w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                  />
                </div>

                <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex items-center justify-between">
                  <div className="pr-4">
                    <h4 className="text-xs font-bold text-white">시험/목표 마감 2주 전 알림{devMode && " (deadline2w)"}</h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">시험일 2주 전부터 실전 모의고사 집중 배치를 제안하는 배너를 표시합니다. (기본 OFF)</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={coachNudges.includes("deadline2w")}
                    onChange={() => handleToggleNudge("deadline2w")}
                    className="w-4 h-4 accent-amber-500 rounded cursor-pointer shrink-0"
                  />
                </div>
              </div>
            </div>
          ) : activeTab === "geminiKey" ? (
            devMode ? <GeminiKeyPanel userId={userId} /> : null
          ) : activeTab === "models" && !devMode ? null : activeTab === "voice" ? (
            <div className="space-y-4">
              <VoicePanel userId={userId} />
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-bold text-slate-200 block">통화 중 교정 메모</span>
                    <span className="text-[11px] text-slate-400">긴 통화에서 앞부분 교정을 튜터가 잊지 않게 짧게 다시 알려 줍니다. 기본은 켜져 있습니다.</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableCorrectionMemo}
                      onChange={(e) => {
                        const val = e.target.checked;
                        setEnableCorrectionMemo(val);
                        setCorrectionMemoEnabled(val);
                      }}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-amber-500"></div>
                  </label>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  꺼도 통화와 교정 품질은 그대로입니다. 주소에 <span className="font-mono">?correctionMemo=off</span>를 붙여도 이번 페이지만 꺼집니다.
                </p>
              </div>
            </div>
          ) : activeTab === "usage" ? (
            <UsagePanel userId={userId} />
          ) : activeTab === "feed" ? (
            <FeedSettingsPanel userId={userId} />
          ) : activeTab === "prompts" ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="p-3 rounded-lg bg-amber-500/5 border border-amber-500/20 text-xs text-amber-300">
                여기 적은 내용은 통화할 때 튜터에게 전달돼요. 내 직무·관심 주제·약점에 맞춰 질문과 교정을 받을 수 있어요.
                {devMode && (
                  <span className="block mt-1 font-mono text-amber-300/70">
                    개발자 참고: 원문 튜터 프롬프트는 그대로 두고 통화 시 대괄호 [직무], [Survey topics] 등에 자동으로 넣어요.
                  </span>
                )}
              </div>

              <div>
                <label className="text-xs font-semibold text-slate-300 block mb-1">
                  1. 나의 직무
                </label>
                <input
                  type="text"
                  value={formData.job}
                  onChange={(e) => setFormData({ ...formData, job: e.target.value })}
                  placeholder="예: 조선해양 생산관리 엔지니어"
                  className="w-full bg-[#121824] border border-slate-700 rounded-lg px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-slate-300 block mb-1">
                  2. OPIc 서베이에서 고른 주제
                </label>
                <input
                  type="text"
                  value={formData.surveyTopics}
                  onChange={(e) => setFormData({ ...formData, surveyTopics: e.target.value })}
                  placeholder="예: watching movies, going to parks, domestic travel, overseas travel, jogging"
                  className="w-full bg-[#121824] border border-slate-700 rounded-lg px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-slate-300 block mb-1">
                  3. 필리 조선소에서 맡을 역할
                </label>
                <input
                  type="text"
                  value={formData.phillyRole}
                  onChange={(e) => setFormData({ ...formData, phillyRole: e.target.value })}
                  placeholder="예: production planning engineer / QA / procurement"
                  className="w-full bg-[#121824] border border-slate-700 rounded-lg px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-semibold text-slate-300 block mb-1">
                    OPIc 최근 취약점 (3줄 또는 none yet)
                  </label>
                  <textarea
                    rows={3}
                    value={formData.opicWeakPoints}
                    onChange={(e) => setFormData({ ...formData, opicWeakPoints: e.target.value })}
                    className="w-full bg-[#121824] border border-slate-700 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-300 block mb-1">
                    Philly 비즈니스 최근 취약점
                  </label>
                  <textarea
                    rows={3}
                    value={formData.phillyWeakPoints}
                    onChange={(e) => setFormData({ ...formData, phillyWeakPoints: e.target.value })}
                    className="w-full bg-[#121824] border border-slate-700 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-300 block mb-1">
                    여행 영어 최근 취약점
                  </label>
                  <textarea
                    rows={3}
                    value={formData.travelWeakPoints}
                    onChange={(e) => setFormData({ ...formData, travelWeakPoints: e.target.value })}
                    className="w-full bg-[#121824] border border-slate-700 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>

              {onSaveTimeZone && (
                <div>
                  <label className="text-xs font-semibold text-slate-300 block mb-1">시간대 (요일 루틴·오늘 수업 기준)</label>
                  <select
                    value={normalizeTimeZone(timeZone)}
                    onChange={(e) => {
                      onSaveTimeZone(e.target.value).catch((err) => console.warn("[Settings] time zone save failed:", err));
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200"
                  >
                    {timeZoneChoices(timeZone).map((tz) => (
                      <option key={tz.value} value={tz.value}>
                        {tz.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-500 mt-1">
                    아침 강의 발송 시각은 한국 시간(KST) 기준 그대로예요.
                  </p>
                </div>
              )}

              <div className="pt-2 flex items-center justify-between border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onResetProgressRequest();
                  }}
                  className="text-xs text-slate-400 hover:text-amber-400 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>목표별 진도 다시 설정하기</span>
                </button>

                <button
                  type="submit"
                  disabled={saving}
                  className="py-2.5 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer shadow-md shadow-amber-500/20"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{saving ? "저장 중..." : "설정 저장"}</span>
                </button>
              </div>
            </form>
          ) : activeTab === "models" && devMode ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-3">
                <div className="flex items-center gap-2 text-slate-200 text-xs font-bold">
                  <Cpu className="w-4 h-4 text-amber-400" />
                  <span>Part B-1 고정 모델 구성</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
                  <div className="p-2 rounded bg-slate-800/50">
                    <span className="text-slate-400 block text-[10px]">LIVE_MODEL (실시간 대화)</span>
                    <span className="text-emerald-400 font-bold">{CURRENT_MODEL_CONFIG.liveModel}</span>
                  </div>
                  <div className="p-2 rounded bg-slate-800/50">
                    <span className="text-slate-400 block text-[10px]">TEXT_MODEL (복기·대본·채점)</span>
                    <span className="text-cyan-400 font-bold">{CURRENT_MODEL_CONFIG.textModel}</span>
                  </div>
                  <div className="p-2 rounded bg-slate-800/50">
                    <span className="text-slate-400 block text-[10px]">STT_ENGINE (기록용 받아쓰기)</span>
                    <span className="text-purple-400 font-bold">
                      {CURRENT_MODEL_CONFIG.geminiSttModel} ({CURRENT_MODEL_CONFIG.geminiSttMode})
                    </span>
                  </div>
                  <div className="p-2 rounded bg-slate-800/50">
                    <span className="text-slate-400 block text-[10px]">TTS_ENGINE (강의 음성 합성)</span>
                    <span className="text-amber-400 font-bold">{CURRENT_MODEL_CONFIG.geminiTtsModel}</span>
                  </div>
                </div>
              </div>

              {/* B-3 Requirement 2 Toggle: 1-minute partial transcribe */}
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-bold text-slate-200 block">통화 중 1분 단위 임시 받아쓰기</span>
                    <span className="text-[11px] text-slate-400 font-mono text-purple-300">gemini-3.5-transcribe VERBATIM (B-3)</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enablePartialStt}
                      onChange={(e) => {
                        const val = e.target.checked;
                        setEnablePartialStt(val);
                        setPartialTranscribeEnabled(val);
                      }}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-amber-500"></div>
                  </label>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {PARTIAL_TRANSCRIBE_DESCRIPTION}
                </p>
              </div>

              {/* EL-18 구글 스트리밍 시험 모드 (PoC). 기본 꺼짐, 이 브라우저에만 저장 */}
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-bold text-slate-200 block">{CALL_ENGINE_POC_TITLE}</span>
                    <span className="text-[11px] text-slate-400 font-mono text-purple-300">
                      {POC_STT_MODEL} → {POC_TEXT_VARIANTS[pocTextVariant].model} → {POC_TTS_MODEL}
                    </span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      aria-label={CALL_ENGINE_POC_TITLE}
                      checked={enableCascadePoc}
                      onChange={(e) => {
                        const val = e.target.checked;
                        setEnableCascadePoc(val);
                        setCascadePocEnabled(val);
                      }}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-amber-500"></div>
                  </label>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {CALL_ENGINE_POC_DESCRIPTION}
                </p>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <label htmlFor="poc-text-variant" className="font-bold text-slate-200">
                    {POC_TEXT_VARIANT_TITLE}
                  </label>
                  <select
                    id="poc-text-variant"
                    aria-label={POC_TEXT_VARIANT_TITLE}
                    value={pocTextVariant}
                    onChange={(e) => {
                      const v = parsePocTextVariant(e.target.value);
                      setPocTextVariant(v);
                      setStoredPocTextVariant(v);
                    }}
                    className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-slate-100 font-mono text-[11px]"
                  >
                    <option value="a">{POC_TEXT_VARIANT_OPTION_LABELS.a} · {POC_TEXT_VARIANTS.a.model}</option>
                    <option value="b">{POC_TEXT_VARIANT_OPTION_LABELS.b} · {POC_TEXT_VARIANTS.b.model}</option>
                  </select>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  {POC_TEXT_VARIANT_DESCRIPTION}
                </p>
              </div>

              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2 text-xs">
                <div className="flex items-center gap-2 text-slate-200 font-bold">
                  <Shield className="w-4 h-4 text-emerald-400" />
                  <span>보안 및 허용 계정 (B-1)</span>
                </div>
                <p className="text-slate-300 text-[11px]">
                  본 웹앱은 1인 전용으로 구성되어 있으며, 허용된 Google 계정 외 모든 로그인은 즉시 차단됩니다.
                </p>
                <div className="p-2 rounded bg-slate-800/50 text-[11px] font-mono text-emerald-300">
                  허용 계정: {ALLOWED_USER_EMAIL}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-slate-200 text-xs font-bold">
                    <FileAudio className="w-4 h-4 text-emerald-400" />
                    <span>통화 녹음 (10초 단위로 저장)</span>
                  </div>
                  <span className="text-[11px] text-slate-400 font-mono">
                    최근 {sessionsList.length}개 세션 보존됨
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  통화 중 소리는 10초씩 나뉘어 이 기기에 먼저 저장된 뒤 서버에 올라가요.
                </p>
                {devMode && (
                  <p className="text-[11px] text-slate-500 font-mono">
                    개발자 참고: B-3 · IndexedDB 임시 기록 후 Cloud Storage 업로드
                  </p>
                )}
                {pendingLocalChunks.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs space-y-2">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
                      <span>아직 올라가지 못한 녹음 조각: {pendingLocalChunks.length}개</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={handleRetryPendingNow}
                        disabled={pendingActionBusy || !userId}
                        className="px-2.5 py-1.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${retryingPending ? "animate-spin" : ""}`} />
                        지금 다시 올리기
                      </button>
                      <button
                        type="button"
                        onClick={handleDeletePendingChunks}
                        disabled={pendingActionBusy}
                        className="px-2.5 py-1.5 rounded-md bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        남은 조각 지우기
                      </button>
                    </div>
                  </div>
                )}
                {pendingActionStatus && (
                  <p className={`text-[11px] ${pendingActionStatus.isError ? "text-rose-300" : "text-slate-300"}`}>
                    {pendingActionStatus.message}
                  </p>
                )}
              </div>

              {loadingRecordings ? (
                <div className="text-center py-8 text-xs text-slate-400">녹음 기록을 불러오는 중...</div>
              ) : sessionsList.length === 0 ? (
                <div className="text-center py-8 text-xs text-slate-500 bg-slate-900/30 rounded-xl border border-slate-800">
                  아직 기록된 통화 세션이 없습니다. 홈에서 통화를 시작하면 10초 조각들이 이곳에 보존됩니다.
                </div>
              ) : (
                <div className="space-y-3 max-h-[45vh] overflow-y-auto pr-1">
                  {sessionsList.map((sess) => (
                    <div key={sess.id} className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-amber-300 font-mono">
                          {sess.goalId?.toUpperCase()} · {sess.lessonIndex}과
                        </span>
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            sess.status === "done"
                              ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                              : sess.status === "pending_review"
                              ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                              : "bg-sky-500/20 text-sky-300 border border-sky-500/30"
                          }`}>
                            {sess.status === "done" ? "완료됨" : sess.status === "pending_review" ? "복기 대기" : "진행 중"}
                          </span>
                          <span className="text-slate-400 text-[10px] font-mono">
                            {sess.startedAt ? new Date(sess.startedAt).toLocaleTimeString() : ""}
                          </span>
                        </div>
                      </div>

                      {/* Chunks summary */}
                      <div className="text-[11px] text-slate-300 flex items-center justify-between">
                        <span>10초 녹음 조각: <strong>{sess.recordingChunks?.length || 0}개</strong></span>
                        <span>1분 받아쓰기: <strong>{sess.sttPartial?.length || 0}건</strong></span>
                        {devMode && (
                          <span className="text-slate-400 font-mono text-[10px]">{sess.connectionPath || "direct"}</span>
                        )}
                      </div>

                      {/* Chunks list details */}
                      {sess.recordingChunks && sess.recordingChunks.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-800 space-y-1">
                          <span className="text-[10px] text-slate-400 block font-semibold">최근 녹음 조각 목록:</span>
                          <div className="space-y-1 max-h-28 overflow-y-auto">
                            {sess.recordingChunks.map((chunk, cIdx) => (
                              <div key={cIdx} className="flex items-center justify-between text-[10px] bg-slate-800/40 px-2 py-1 rounded">
                                <span className="font-mono text-slate-300">
                                  #{chunk.index} ({chunk.durationSeconds || 10}초)
                                </span>
                                {devMode && (
                                  <span className="truncate max-w-[180px] text-slate-400 font-mono">
                                    {chunk.path}
                                  </span>
                                )}
                                <span className="text-emerald-400 font-bold">
                                  {chunk.uploaded ? "업로드 완료" : "대기 중"}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* sttPartial preview */}
                      {sess.sttPartial && sess.sttPartial.length > 0 && (
                        <div className="pt-1.5 border-t border-slate-800 text-[10px] text-purple-300">
                          <span className="font-bold text-purple-400 block mb-0.5">1분 단위 받아쓰기:</span>
                          {sess.sttPartial.map((stt, sIdx) => (
                            <div key={sIdx} className="bg-purple-950/20 border border-purple-800/30 p-1.5 rounded mb-1">
                              <span className="font-mono text-[9px] text-purple-400 mr-1.5">[{stt.timeRange}]</span>
                              <span>{stt.transcript}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 고급 설정 보기 토글 (기본 꺼짐) */}
        <div className="px-5 py-2.5 border-t border-slate-800 flex items-center justify-end">
          <button
            type="button"
            onClick={() => {
              const next = !devMode;
              setDevMode(next);
              if (!next && SETTINGS_TABS.some((t) => t.id === activeTab && t.devOnly)) {
                setActiveTab("prompts");
              }
            }}
            className="text-[11px] text-slate-500 hover:text-slate-300 cursor-pointer"
          >
            {devMode ? ADVANCED_TOGGLE_TEXT.hide : ADVANCED_TOGGLE_TEXT.show}
          </button>
        </div>
      </div>
    </div>
  );
};
