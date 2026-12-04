/**
 * 코치 진도 조정 순수 함수(S5b-1). 현행 `src/data/progressAdjust.ts`(AICall main b167296, 1,356줄)를 이식했다.
 *
 * 그대로 가져온 규칙: 의도 5가지(`postpone`·`pull_forward`·`set_lesson`·`set_pace`·`undo`), 한국어 단서 의도 교정
 * (`reconcileProgressIntent`의 BACK/RESET/ONCE/PACE/AMOUNT 정규식), 서버가 계산하는 `after`·안내 문구(`buildProgressProposal`),
 * 1~7과 당기기 상한, 속도 1~3 상한, 마지막 과 보호, stale 검사(`isStaleProgressChange`), 되돌리기 대상 고르기(`pickUndoTarget`),
 * 빠른 답 분류(`classifyQuickReply`), 캘린더 불변 문구(`CALENDAR_INVARIANT`).
 *
 * 바꾼 점: 다수 트랙(goals·goalId·todayGoalId·트랙별 짧은 이름·기본 요일 트랙 배정)과 QA 미리보기 분기
 * (`QA_PREVIEW_HINT`·`qaBlocksPlanChange`·`proposalQaPreview`·`progressReplyForDisplay`)를 지웠다.
 * 대상은 활성 목록 Plan 하나이고, 위치는 저장하지 않고 `lessonPace.nextLessonIndex`로 계산한 값(0부터)을 쓴다.
 * 사용자에게 보이는 과 번호는 1부터(`index + 1`)다. 변경 전후 값은 Plan 필드(기준점·속도)로 표현한다.
 *
 * Firebase·DOM·시계를 쓰지 않는다(오늘 날짜는 호출자가 KST 문자열로 넘긴다).
 */
import type { DayKey, Plan, WeeklyPattern } from '../../../shared/types/entities.js';
import { nextLessonIndex } from '../lessonPace.js';
import { isLessonDay, MAX_LESSONS_PER_CALL, MIN_LESSONS_PER_CALL, normalizeLessonsPerCall } from '../planValidation.js';

export type ProgressIntent = 'postpone' | 'pull_forward' | 'set_lesson' | 'set_pace' | 'undo';
export const PROGRESS_INTENTS: readonly ProgressIntent[] = ['postpone', 'pull_forward', 'set_lesson', 'set_pace', 'undo'];

/** 한 번에 당길 수 있는 최대 과 수(현행 그대로). */
export const MAX_PULL_FORWARD = 7;

export const CALENDAR_INVARIANT = '구글 캘린더 「영어 코치」 일정은 바뀌지 않습니다';
export const APPROVE_HINT = "카드에서 [승인]하거나 '응'이라고 답해 주세요.";

/** 승인 때 바뀌는 Plan 필드(기준점·속도). PlanChange.before/after가 이 모양이다. */
export type ProgressPlanFields = Pick<Plan, 'anchor_lesson_index' | 'anchor_completed_calls' | 'lessons_per_call'>;

/** 활성 목록 하나의 현재 상태(서버가 Plan·Progress·정적 목록으로 계산해 넘긴다). */
export interface ProgressContext {
  /** 목록 표시 이름(예: 「미국 여행」). */
  listLabel: string;
  /** 정적 목록 과 수(1 이상). */
  lessonCount: number;
  /** `nextLessonIndex`가 계산한 다음 수업 위치(0부터). */
  currentIndex: number;
  /** 마지막 과까지 마쳤는지. */
  completed: boolean;
  /** 지금 Plan의 속도와 같은 목록 Progress의 완료 통화 수. */
  lessonsPerCall: 1 | 2 | 3;
  completedCalls: number;
  weeklyPattern: WeeklyPattern | null;
  /** 표시 전용 수업 시각 'HH:mm'. null이면 시각을 말하지 않는다. */
  lessonTime: string | null;
  /** 오늘 KST 'YYYY-MM-DD'. */
  todayKst: string;
  /** 사용자가 보낸 원문(의도 교정·과 수 추출에 쓴다). */
  userText?: string;
}

/** 모델이 도구 인자로 준 값(검증 전). `lesson_number`는 사용자에게 보이는 1부터 번호. */
export interface ProgressArgs {
  intent?: unknown;
  days?: unknown;
  lesson_number?: unknown;
}

export interface PostponeInfo {
  lesson_number: number;
  next_date: string | null;
}

export type ProgressResult =
  | {
      type: 'proposal';
      intent: 'pull_forward' | 'set_lesson' | 'set_pace';
      summary: string;
      reply: string;
      /** 제안 순간 위치를 기준점으로 표현한 값(같은 위치·속도). stale 검사가 이 값과 승인 순간 값을 비교한다. */
      before: ProgressPlanFields;
      after: ProgressPlanFields;
    }
  | { type: 'info'; intent: 'postpone'; reply: string; info: PostponeInfo; title: string; lines: string[] }
  | { type: 'noop' | 'clarify' | 'invalid' | 'undo_request'; reply: string };

const WEEKDAY_KEYS_UTC: readonly DayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY_KO: Record<DayKey, string> = { mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토', sun: '일' };

const BACK_RE = /미뤄|미루|늦춰|연기/;
const RESET_RE = /원래\s*(속도|페이스)|(하루|1과|한\s*과)씩으로/;
const ONCE_RE = /한\s*번만|이번만|한\s*번에|점프|건너뛰/;
const PACE_RE = /씩|매\s*(통화|번|수업)|앞으로\s*계속|속도|페이스/;
const AMOUNT_RE = /(하루|이틀|사흘|나흘)\s*치|\d+\s*일\s*치/;

function parseYmd(d: string): { year: number; month: number; day: number } | null {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const [year, month, day] = d.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function weekdayKey(d: string): DayKey {
  const parsed = parseYmd(d);
  if (!parsed) return 'mon';
  return WEEKDAY_KEYS_UTC[new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay()] as DayKey;
}

export function addDays(d: string, n: number): string {
  const parsed = parseYmd(d);
  if (!parsed || !Number.isFinite(n)) return d;
  return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + Math.trunc(n))).toISOString().slice(0, 10);
}

/** 'M/D(요일)'. */
export function formatDay(d: string): string {
  const parsed = parseYmd(d);
  if (!parsed) return d;
  return `${parsed.month}/${parsed.day}(${WEEKDAY_KO[weekdayKey(d)]})`;
}

/** 요일 패턴에서 다음 수업 날(오늘 포함 여부 선택, 14일 안). 패턴이 null이면 매일. */
export function nextLessonDate(pattern: WeeklyPattern | null, todayKst: string, includeToday: boolean): string | null {
  if (!parseYmd(todayKst)) return null;
  const start = includeToday ? 0 : 1;
  for (let offset = start; offset < start + 14; offset += 1) {
    const candidate = addDays(todayKst, offset);
    if (isLessonDay(pattern, weekdayKey(candidate))) return candidate;
  }
  return null;
}

function whenLabel(ctx: ProgressContext, date: string | null): string {
  if (date === null) return '다음 수업';
  return ctx.lessonTime === null ? `${formatDay(date)} 수업` : `${formatDay(date)} ${ctx.lessonTime} 수업`;
}

function parseOptionalNumber(v: unknown): number {
  if (v === undefined || v === null || typeof v === 'boolean') return Number.NaN;
  if (typeof v === 'string' && v.trim() === '') return Number.NaN;
  return Number(v);
}

/** 당길 과 수: 없거나 0 이하면 1, 7 넘으면 7(현행 `clampDays`). */
export function clampDays(v: unknown): number {
  const n = parseOptionalNumber(v);
  if (!Number.isFinite(n)) return 1;
  const floored = Math.floor(n);
  if (floored <= 0) return 1;
  return Math.min(floored, MAX_PULL_FORWARD);
}

/** 사용자 글에서 과·일 수를 뽑는다(현행 그대로). 없으면 null. */
export function parseDayCount(text?: string): number | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (/나흘|네\s*(?:과|개|일)/.test(text)) return 4;
  if (/사흘|세\s*(?:과|개|일)/.test(text)) return 3;
  if (/이틀|두\s*(?:과|개|일)/.test(text)) return 2;
  if (/하루|한\s*(?:과|개|일)/.test(text)) return 1;
  const unitMatch = text.match(/(\d+)\s*(?:과|일\s*치|개|씩)/);
  if (unitMatch) return Number(unitMatch[1]);
  const dayMatch = text.match(/(?:^|[^월\d]\s*)(\d+)\s*일/);
  if (dayMatch) return Number(dayMatch[1]);
  return null;
}

/** 모델이 고른 pull_forward/set_pace를 한국어 단서로 교정한다(현행 그대로). */
export function reconcileProgressIntent(
  intent: unknown,
  userText?: string,
): { intent: unknown; ambiguousPace?: true; forceDays?: number } {
  if (typeof userText !== 'string' || !userText.trim()) return { intent };
  if (intent !== 'pull_forward' && intent !== 'set_pace') return { intent };
  if (BACK_RE.test(userText)) return { intent: 'postpone' };
  if (RESET_RE.test(userText)) return { intent: 'set_pace', forceDays: 1 };
  if (ONCE_RE.test(userText)) return { intent: 'pull_forward' };
  if (PACE_RE.test(userText)) return { intent: 'set_pace' };
  if (AMOUNT_RE.test(userText)) return { intent, ambiguousPace: true };
  return { intent };
}

/** 받침 유무로 고른 조사(「미국 여행은」·「OPIC은」). 한글이 아니면 영문 끝 글자 발음으로 근사한다. */
function hasBatchim(word: string): boolean {
  const last = word.trim().slice(-1);
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 !== 0;
  return /[bcklmnpt]$/i.test(last);
}

export function withTopicJosa(word: string): string {
  return `${word}${hasBatchim(word) ? '은' : '는'}`;
}

export function withObjectJosa(word: string): string {
  return `${word}${hasBatchim(word) ? '을' : '를'}`;
}

function lessonNo(index: number): number {
  return index + 1;
}

function skippedList(fromIndex: number, toIndex: number): string {
  const out: number[] = [];
  for (let i = fromIndex; i < toIndex; i += 1) out.push(lessonNo(i));
  return `${out.join('·')}과`;
}

/** 제안 순간 위치를 기준점으로 쓴 값. 같은 위치·속도라 계산 결과가 지금과 같다. */
function snapshotOf(ctx: ProgressContext): ProgressPlanFields {
  return { anchor_lesson_index: ctx.currentIndex, anchor_completed_calls: ctx.completedCalls, lessons_per_call: ctx.lessonsPerCall };
}

function paceSentences(ctx: ProgressContext, newPace: number): string[] {
  const lines: string[] = [];
  const cur = ctx.currentIndex;
  const last = ctx.lessonCount - 1;
  if (newPace > 1) {
    lines.push(`앞으로 매 통화마다 ${newPace}과씩 올라갑니다`);
    const nextAfter = Math.min(cur + newPace, last);
    lines.push(`지금은 ${lessonNo(cur)}과 그대로이고, ${lessonNo(cur)}과를 마치면 다음은 ${lessonNo(nextAfter)}과입니다`);
    if (nextAfter > cur + 1) lines.push(`건너뛰는 ${skippedList(cur + 1, nextAfter)}는 진도에서 완료로 봅니다`);
    lines.push(`마지막 ${lessonNo(last)}과는 건너뛰지 않습니다`);
  } else {
    lines.push(`앞으로는 통화를 마칠 때마다 1과씩 올라갑니다(지금은 매 통화 ${ctx.lessonsPerCall}과씩)`);
    lines.push(`지금은 ${lessonNo(cur)}과 그대로입니다`);
  }
  return lines;
}

function buildPostpone(ctx: ProgressContext): ProgressResult {
  const next = nextLessonDate(ctx.weeklyPattern, ctx.todayKst, false);
  const no = lessonNo(ctx.currentIndex);
  const lines = [`다음 ${ctx.listLabel} ${no}과 · ${next === null ? '다음 수업일' : whenLabel(ctx, next)}`, CALENDAR_INVARIANT];
  return {
    type: 'info',
    intent: 'postpone',
    title: '오늘 건너뜀',
    lines,
    info: { lesson_number: no, next_date: next },
    reply: `${ctx.listLabel} ${no}과 그대로 둘게요(${whenLabel(ctx, next)}). 진도는 통화를 마칠 때만 올라가니 오늘 못 하셔도 다음 수업에서 그대로 이어집니다. ${CALENDAR_INVARIANT}.`,
  };
}

function buildAmbiguousPaceClarify(args: ProgressArgs, ctx: ProgressContext): ProgressResult {
  const parsed = parseOptionalNumber(args.days);
  const count = Number.isInteger(parsed) && parsed > 0 ? parsed : (parseDayCount(ctx.userText) ?? 2);
  const paceCount = Math.min(Math.max(count, MIN_LESSONS_PER_CALL), MAX_LESSONS_PER_CALL);
  return {
    type: 'clarify',
    reply: `「한 번만 ${count}과 점프」인지 「앞으로 매 통화 ${paceCount}과씩」인지 알려 주세요.`,
  };
}

function buildPullForward(args: ProgressArgs, ctx: ProgressContext): ProgressResult {
  const rawDays = parseOptionalNumber(args.days);
  const fromArgs = Number.isFinite(rawDays) ? rawDays : (parseDayCount(ctx.userText) ?? 1);
  const clampedOver7 = Math.floor(fromArgs) > MAX_PULL_FORWARD;
  const days = clampDays(fromArgs);
  const last = ctx.lessonCount - 1;
  const cur = ctx.currentIndex;
  if (ctx.completed || cur >= last) {
    return { type: 'noop', reply: `${withTopicJosa(ctx.listLabel)} 이미 마지막 과예요. 더 앞당길 과가 없습니다.` };
  }
  const target = Math.min(cur + days, last);
  const before = snapshotOf(ctx);
  const after: ProgressPlanFields = { ...before, anchor_lesson_index: target };
  const next = nextLessonDate(ctx.weeklyPattern, ctx.todayKst, true);
  const paceNote = `이번 한 번만 ${target - cur}과 앞당깁니다. 그 뒤로는 지금처럼 통화를 마칠 때마다 ${ctx.lessonsPerCall}과씩 올라갑니다`;
  const clampNote = clampedOver7 ? ' (한 번에 최대 7과까지만 앞당길 수 있어 7과로 맞췄어요)' : '';
  return {
    type: 'proposal',
    intent: 'pull_forward',
    summary: `${ctx.listLabel} ${lessonNo(cur)}과 → ${lessonNo(target)}과 (${paceNote})`,
    reply:
      `${withObjectJosa(ctx.listLabel)} ${lessonNo(cur)}과에서 ${lessonNo(target)}과로 한 번에 앞당기는 안을 준비했어요. ` +
      `${skippedList(cur, target)}는 건너뛰고 ${whenLabel(ctx, next)}부터 ${lessonNo(target)}과를 해요. ` +
      `${paceNote}.${clampNote} ${CALENDAR_INVARIANT}. ${APPROVE_HINT}`,
    before,
    after,
  };
}

function buildSetPace(args: ProgressArgs, ctx: ProgressContext, forceDays?: number): ProgressResult {
  let raw: number | null;
  if (typeof forceDays === 'number' && Number.isInteger(forceDays)) {
    raw = forceDays;
  } else {
    const argN = parseOptionalNumber(args.days);
    raw = Number.isInteger(argN) ? argN : parseDayCount(ctx.userText);
  }
  if (raw === null) return { type: 'clarify', reply: '매 통화 몇 과씩 올릴까요? 1~3과 중에서 골라 주세요.' };
  const clampedOver3 = raw > MAX_LESSONS_PER_CALL;
  const newPace = normalizeLessonsPerCall(Math.min(Math.max(raw, MIN_LESSONS_PER_CALL), MAX_LESSONS_PER_CALL));
  if (newPace === ctx.lessonsPerCall) {
    return { type: 'noop', reply: `${withTopicJosa(ctx.listLabel)} 이미 매 통화 ${newPace}과씩이에요.` };
  }
  const before = snapshotOf(ctx);
  // 속도를 바꿔도 기준점을 지금 위치로 다시 잡는다(과거 통화에 새 속도를 소급하지 않는다).
  const after: ProgressPlanFields = { ...before, lessons_per_call: newPace };
  const clampNote = clampedOver3 ? ' (매 통화 최대 3과까지라 3과씩으로 맞췄어요)' : '';
  return {
    type: 'proposal',
    intent: 'set_pace',
    summary: `${ctx.listLabel} 매 통화 ${ctx.lessonsPerCall}과씩 → ${newPace}과씩`,
    reply: `${paceSentences(ctx, newPace).join('. ')}.${clampNote} ${CALENDAR_INVARIANT}. ${APPROVE_HINT}`,
    before,
    after,
  };
}

function buildSetLesson(args: ProgressArgs, ctx: ProgressContext): ProgressResult {
  const raw = parseOptionalNumber(args.lesson_number);
  const range = `${withTopicJosa(ctx.listLabel)} 1~${ctx.lessonCount}과까지 있어요.`;
  if (!Number.isInteger(raw)) return { type: 'invalid', reply: `${range} 정수 과 번호를 알려 주세요.` };
  if (raw < 1 || raw > ctx.lessonCount) return { type: 'invalid', reply: range };
  const target = raw - 1;
  const cur = ctx.currentIndex;
  if (target === cur && !ctx.completed) {
    return { type: 'noop', reply: `${withTopicJosa(ctx.listLabel)} 이미 ${raw}과예요. 바꾸지 않고 그대로 둘게요.` };
  }
  const before = snapshotOf(ctx);
  const after: ProgressPlanFields = { ...before, anchor_lesson_index: target };
  const next = nextLessonDate(ctx.weeklyPattern, ctx.todayKst, true);
  const direction = target > cur ? `${skippedList(cur, target)}는 건너뜁니다.` : `${raw}과로 돌아갑니다.`;
  return {
    type: 'proposal',
    intent: 'set_lesson',
    summary: `${ctx.listLabel} ${lessonNo(cur)}과 → ${raw}과`,
    reply:
      `${withObjectJosa(ctx.listLabel)} ${lessonNo(cur)}과에서 ${raw}과로 바꾸는 안을 준비했어요. ${direction} ` +
      `${whenLabel(ctx, next)}부터 ${raw}과예요. ${CALENDAR_INVARIANT}. ${APPROVE_HINT}`,
    before,
    after,
  };
}

/** 모델 인자 + 사용자 원문 → 서버가 계산한 제안·안내·질문(현행 `buildProgressProposal`). 쓰기 없음. */
export function buildProgressProposal(args: ProgressArgs, ctx: ProgressContext): ProgressResult {
  const reconciled = reconcileProgressIntent(args?.intent, ctx.userText);
  const intent = reconciled.intent;
  if (intent === 'undo') return { type: 'undo_request', reply: '방금 바꾼 진도를 되돌릴까요? 아래에서 확인해 주세요.' };
  if (intent === 'postpone') return buildPostpone(ctx);
  if (intent === 'pull_forward' || intent === 'set_pace') {
    if (reconciled.ambiguousPace) return buildAmbiguousPaceClarify(args, ctx);
    return intent === 'pull_forward' ? buildPullForward(args, ctx) : buildSetPace(args, ctx, reconciled.forceDays);
  }
  if (intent === 'set_lesson') return buildSetLesson(args, ctx);
  return {
    type: 'invalid',
    reply: '지원하지 않는 진도 조정 요청이에요. 미루기, 앞당기기, 속도 변경, 특정 과 지정, 되돌리기만 도와드릴 수 있어요. 수업 목록 전환은 설정에서 할 수 있어요.',
  };
}

/** 승인 순간의 실제 위치·속도. */
export interface LiveProgress {
  index: number;
  /** 정적 목록 과 수(되돌린 뒤 위치 계산용). */
  lesson_count: number;
  completed_calls: number;
  lessons_per_call: 1 | 2 | 3;
}

/**
 * 제안 뒤 위치·속도가 바뀌었는지(현행 `isStaleProgressChange`). 위치를 바꾸는 제안은 위치를, 속도 제안은 속도를 본다.
 * `before`는 제안 순간 위치를 기준점으로 쓴 값이라 `anchor_lesson_index`가 곧 그때의 위치다.
 */
export function isStaleProgressChange(
  change: { intent: string; before: Partial<ProgressPlanFields> },
  live: LiveProgress,
): boolean {
  if (change.intent === 'pull_forward' || change.intent === 'set_lesson') {
    return change.before.anchor_lesson_index !== live.index;
  }
  if (change.intent === 'set_pace') {
    return normalizeLessonsPerCall(change.before.lessons_per_call) !== live.lessons_per_call;
  }
  return false;
}

export interface UndoCandidate {
  change_id: string;
  intent: string;
  status: string;
  /** 승인 시각 ms(없으면 0). */
  decided_at_ms: number;
  reverted: boolean;
  before: Partial<ProgressPlanFields>;
  after: Partial<ProgressPlanFields>;
}

export type PickUndoResult =
  | { ok: true; change_id: string; restore: ProgressPlanFields; text_ko: string }
  | { ok: false; reason: 'none' | 'moved'; reply: string };

const UNDO_INTENTS = new Set(['pull_forward', 'set_lesson', 'set_pace']);
const MOVED_REPLY = '그 뒤로 수업을 하셔서 되돌리면 진도가 뒤로 가요. 진도 바꾸기로 직접 지정해 주세요';

function isFields(value: Partial<ProgressPlanFields>): value is ProgressPlanFields {
  return (
    typeof value.anchor_lesson_index === 'number' &&
    typeof value.anchor_completed_calls === 'number' &&
    typeof value.lessons_per_call === 'number'
  );
}

/**
 * 되돌릴 대상(현행 `pickUndoTarget`): 승인됐고 아직 되돌리지 않은 진도 변경 중 가장 최근 것 하나만.
 * 그 변경이 바꾼 항목만 되돌린다. 위치를 바꾼 변경은 그 뒤 정상 통화가 있었으면(`moved`) 막는다(진도가 뒤로 가므로).
 * 속도 변경은 그 뒤 통화가 있었으면 지금 위치를 기준점으로 다시 잡고 속도만 되돌린다(과거 통화 미소급).
 */
export function pickUndoTarget(candidates: readonly UndoCandidate[], live: LiveProgress, listLabel: string): PickUndoResult {
  const approved = candidates.filter((c) => c.status === 'approved' && !c.reverted && UNDO_INTENTS.has(c.intent));
  if (approved.length === 0) return { ok: false, reason: 'none', reply: '되돌릴 진도 조정이 없어요' };
  let latest = approved[0] as UndoCandidate;
  for (const c of approved.slice(1)) {
    if (c.decided_at_ms > latest.decided_at_ms) latest = c;
  }
  const { before, after } = latest;
  if (!isFields(before) || !isFields(after)) return { ok: false, reason: 'none', reply: '되돌릴 진도 조정이 없어요' };
  const callsSince = live.completed_calls !== after.anchor_completed_calls;
  if (latest.intent === 'set_pace') {
    if (live.lessons_per_call !== after.lessons_per_call) return { ok: false, reason: 'moved', reply: MOVED_REPLY };
    const restore: ProgressPlanFields = callsSince
      ? { anchor_lesson_index: live.index, anchor_completed_calls: live.completed_calls, lessons_per_call: before.lessons_per_call }
      : { ...before };
    return {
      ok: true,
      change_id: latest.change_id,
      restore,
      text_ko: `${listLabel} 매 통화 ${after.lessons_per_call}과씩 → ${before.lessons_per_call}과씩으로 되돌릴까요? ${CALENDAR_INVARIANT}`,
    };
  }
  if (callsSince || live.index !== after.anchor_lesson_index) return { ok: false, reason: 'moved', reply: MOVED_REPLY };
  // `before`는 승인 순간의 실제 Plan 기준점이다. 그 뒤 통화가 없었으므로 되돌린 위치는 승인 직전 위치와 같다.
  const restoredIndex = nextLessonIndex(before, { completed_calls: live.completed_calls }, Math.max(1, live.lesson_count)).index;
  return {
    ok: true,
    change_id: latest.change_id,
    restore: { ...before },
    text_ko: `${listLabel} ${lessonNo(live.index)}과 → ${lessonNo(restoredIndex)}과로 되돌릴까요? ${CALENDAR_INVARIANT}`,
  };
}

const APPROVE_REPLIES = new Set(['응', '네', '예', 'ㅇㅇ', '좋아', '그래', '승인', '적용해줘', '오케이', 'ok']);
const REJECT_REPLIES = new Set(['아니', '아니요', 'ㄴㄴ', '거절', '싫어']);
const CANCEL_REPLIES = new Set(['취소', '취소해줘']);
const UNDO_REPLIES = new Set(['되돌려', '되돌려줘', '원래대로', '방금 거 되돌려줘']);

/** 짧은 답 분류(현행 그대로). 대기 카드가 없으면 승인·거절로 보지 않는다. */
export function classifyQuickReply(text: string, opts: { hasPending: boolean }): 'approve' | 'reject' | 'undo' | null {
  if (typeof text !== 'string') return null;
  const normalized = text
    .trim()
    .replace(/[\s\p{P}\p{S}\uFE0F\u200D]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  if (APPROVE_REPLIES.has(normalized)) return opts.hasPending ? 'approve' : null;
  if (REJECT_REPLIES.has(normalized)) return opts.hasPending ? 'reject' : null;
  if (CANCEL_REPLIES.has(normalized)) return opts.hasPending ? 'reject' : 'undo';
  if (UNDO_REPLIES.has(normalized)) return 'undo';
  return null;
}

/** 적용 뒤 확인 문구(현행 `formatAppliedProgressReply`). */
export function formatAppliedReply(listLabel: string, after: ProgressPlanFields, intent: string): string {
  if (intent === 'set_pace') return `적용했어요. ${withTopicJosa(listLabel)} 앞으로 매 통화 ${after.lessons_per_call}과씩 올라가요. ${CALENDAR_INVARIANT}.`;
  return `적용했어요. ${withTopicJosa(listLabel)} 다음 수업부터 ${lessonNo(after.anchor_lesson_index)}과예요. ${CALENDAR_INVARIANT}.`;
}
