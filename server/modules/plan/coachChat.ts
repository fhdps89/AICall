import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Timestamp } from 'firebase-admin/firestore';
import type { CoachCard, CoachChatResponse } from '../../../shared/types/api.js';
import type { Account, CoachMemory, CoachMessage, CustomTopic, Mistake, Plan, PlanChange, Progress } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { COACH_TOOLS, type CoachToolName, type CoachToolResult, type Llm } from '../../adapters/llm.js';
import { shiftForInsert, topicEffectiveIndex } from '../../domain/coach/effectiveLessons.js';
import { buildMistakeStats, estimateLevel } from '../../domain/coach/levelEstimate.js';
import {
  APPROVE_HINT,
  buildProgressProposal,
  CALENDAR_INVARIANT,
  classifyQuickReply,
  formatAppliedReply,
  type ProgressArgs,
} from '../../domain/coach/progressAdjust.js';
import { EXPIRED_REPLY, selectQuickReplyTarget } from '../../domain/coach/proposalGate.js';
import { validateTopicDraft } from '../../domain/coach/topicDraft.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import { txCreateValidated, type Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { CoachMessageSchema, MAX_CUSTOM_TOPICS, MistakeSchema, PlanChangeSchema, PlanSchema, ProgressSchema } from '../../lib/schema/index.js';
import { isUlid, newUlid } from '../../lib/ulid.js';
import type { LogOptions } from '../../logger.js';
import { admitCoachMessage } from '../caps/coach.js';
import { txReadUsage } from '../call/dailyLimit.js';
import { mistakesCollectionPath } from '../call/paths.js';
import { progressDocPath } from '../review/progressDefaults.js';
import { approvePlanChange } from './approve.js';
import { txIncrementCoachUsage } from './coachUsage.js';
import { planDocPath } from './defaults.js';
import { CoachError, coachUnavailable } from './errors.js';
import { CURRICULUM_LABEL_KO, liveProgressOf, progressContextOf } from './live.js';
import { extractMemoryRequest, listMemories, MAX_COACH_MEMORIES, txCreateMemory } from './memory.js';
import { coachMessageDocPath, coachMessagesCollectionPath, planChangeDocPath, planChangesCollectionPath } from './paths.js';
import { rejectPlanChange } from './reject.js';
import { listApprovedChanges, previewUndo } from './revert.js';
import { toGateChange, toPlanChangeView } from './views.js';

/** 사용자 메시지 최대 글자 수. [제안치] */
export const MAX_COACH_TEXT_CHARS = 1000;
/** 프롬프트에 싣는 같은 대화 최근 메시지 수. [제안치] */
export const COACH_HISTORY_LIMIT = 10;
/** 읽기 도구 결과를 돌려준 뒤 다시 부르는 최대 횟수(무한 반복 방지). */
export const COACH_MAX_TOOL_ROUNDS = 2;
/** 활성 목록당 추가 토픽 최대 개수(schema MAX_CUSTOM_TOPICS 재사용). */
export const CUSTOM_TOPICS_MAX = MAX_CUSTOM_TOPICS;

export const SWITCH_LIST_REPLY = '수업 목록 바꾸기는 설정 화면에서 할 수 있어요.';
const FALLBACK_REPLY = '무엇을 도와드릴까요? 진도 앞당기기, 특정 과로 이동, 한 번에 몇 과씩 할지 바꾸기를 제안해 드릴 수 있어요.';

export interface CoachChatDeps {
  db: Db;
  clock: Clock;
  llm: Pick<Llm, 'chatWithTools'>;
  sink?: LogOptions['sink'];
}

export interface CoachChatInput {
  coach_session_id?: string;
  text: string;
}

let cachedPrompt: string | null = null;

function findPromptsDir(startDir: string): string {
  let dir = startDir;
  for (;;) {
    const candidate = path.join(dir, 'prompts');
    if (existsSync(path.join(candidate, 'coach_chat.md'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new CoachError('MAINTENANCE', 'prompts/coach_chat.md not found');
    dir = parent;
  }
}

/** 코치 시스템 프롬프트 본문(HTML 주석 제거). */
export function loadCoachPrompt(): string {
  if (cachedPrompt === null) {
    const dir = findPromptsDir(path.dirname(fileURLToPath(import.meta.url)));
    cachedPrompt = readFileSync(path.join(dir, 'coach_chat.md'), 'utf8').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '').trim();
  }
  return cachedPrompt;
}

/** 시스템 프롬프트 = 규칙 + 현재 상태 + 기억(삭제된 기억은 목록에 없으므로 들어가지 않는다). */
export function buildCoachSystemPrompt(plan: Plan, progress: Progress, memories: readonly CoachMemory[], todayKst: string): string {
  const live = liveProgressOf(plan, progress);
  const state = [
    `목록: ${CURRICULUM_LABEL_KO[plan.curriculum_id]}`,
    live.completed ? `진도: ${live.lesson_count}과 모두 완료` : `다음 수업: ${live.index + 1}과 (${live.lesson_title_en}) / 전체 ${live.lesson_count}과`,
    `한 통화에 ${plan.lessons_per_call}과씩`,
    `추가한 토픽: ${plan.custom_topics.length}/${CUSTOM_TOPICS_MAX}개`,
    `완료한 정상 통화: ${progress.completed_calls}회`,
    `오늘(KST): ${todayKst}`,
  ];
  const memoryLines = memories.length === 0 ? ['(없음)'] : memories.map((m) => `- [${m.kind}] ${m.content}`);
  return `${loadCoachPrompt()}\n\n[현재 상태]\n${state.join('\n')}\n\n[기억]\n${memoryLines.join('\n')}`;
}

function isProposalTool(name: CoachToolName): boolean {
  return name === 'propose_plan_change' || name === 'propose_progress_adjust';
}

function argsObject(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

async function readMistakeStats(db: Pick<Db, 'list'>, uid: string, nowMs: number): Promise<Record<string, unknown>> {
  const docs = await db.list(mistakesCollectionPath(uid));
  const mistakes = docs.map((d) => MistakeSchema.parse(d.data) as Mistake);
  const stats = buildMistakeStats(
    mistakes.map((m) => ({ category: m.category, status: m.status, created_at_ms: m.created_at.toMillis() })),
    nowMs,
  );
  const level = estimateLevel(stats);
  // 레벨은 참고용(저장·표시 없음): get_mistake_stats 결과에만 싣는다.
  return { ...stats, level: level.level, level_sample_small: level.sample_small };
}

interface PendingWrite {
  reply: string;
  card?: CoachCard;
  change?: PlanChange;
  costUsd: number;
  memory?: { kind: CoachMemory['kind']; content: string };
}

/**
 * API-31 `POST /api/coach/chat`. 순서:
 *  1) 코치 메시지 상한(40건 [제안치], 429 `CAP_COACH`) — 모든 메시지를 센다.
 *  2) 같은 대화 대기 카드가 있으면 「응/아니/되돌려」 빠른 답을 LLM 없이 처리한다.
 *  3) 그 밖에는 LLM(제안·읽기 도구 4개). 제안 도구는 PlanChange `proposed`만 만들고 Plan은 쓰지 않는다.
 *  4) 마지막 트랜잭션에서 대화 2건·제안·기억·`coach_cost_usd`를 쓴다.
 */
export async function handleCoachChat(deps: CoachChatDeps, account: Account, input: CoachChatInput): Promise<CoachChatResponse> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (text.length === 0 || text.length > MAX_COACH_TEXT_CHARS) throw new CoachError('VALIDATION_FAILED', 'text must be 1..1000 chars');
  if (input.coach_session_id !== undefined && !isUlid(input.coach_session_id)) {
    throw new CoachError('VALIDATION_FAILED', 'coach_session_id must be a ULID');
  }
  await admitCoachMessage(deps, account);

  const uid = account.uid;
  const curriculumId = account.active_curriculum;
  const sessionId = input.coach_session_id ?? newUlid(deps.clock);
  const now = deps.clock.now();
  const today = kstDate(now);
  const [planDoc, progressDoc, sessionDocs] = await Promise.all([
    deps.db.get(planDocPath(uid, curriculumId)),
    deps.db.get(progressDocPath(uid, curriculumId)),
    deps.db.list(planChangesCollectionPath(uid), { field: 'coach_session_id', op: '==', value: sessionId }),
  ]);
  if (planDoc === null || progressDoc === null) throw coachUnavailable();
  const plan = PlanSchema.parse(planDoc) as Plan;
  const progress = ProgressSchema.parse(progressDoc) as Progress;
  const sessionChanges = sessionDocs
    .map((d) => PlanChangeSchema.parse(d.data) as PlanChange)
    .filter((c) => c.curriculum_id === curriculumId);
  const pendingInSession = sessionChanges.filter((c) => c.status === 'proposed');

  const label = CURRICULUM_LABEL_KO[curriculumId];
  const quick = classifyQuickReply(text, { hasPending: pendingInSession.length > 0 });
  let out: PendingWrite | null = null;
  if (quick === 'approve') {
    const pick = selectQuickReplyTarget(pendingInSession.map(toGateChange), { nowMs: now.getTime(), sessionId });
    if (pick.kind === 'one') {
      try {
        const res = await approvePlanChange(deps, uid, pick.change.change_id, { viaQuickReply: true, sessionId });
        if (res.change.intent === 'add_topic') {
          const live = liveProgressOf(res.plan, res.progress);
          const added = res.plan.custom_topics.find((t) => t.change_id === res.change.change_id);
          const title = added?.title_en ?? '';
          out = {
            reply: `적용했어요. '${title}' 토픽을 다음 수업(${live.index + 1}과)으로 넣었어요. ${CALENDAR_INVARIANT}.`,
            costUsd: 0,
          };
        } else {
          out = { reply: formatAppliedReply(label, res.plan, res.change.intent), costUsd: 0 };
        }
      } catch (error) {
        if (!(error instanceof CoachError)) throw error;
        out = { reply: error.messageKo, costUsd: 0 };
      }
    } else if (pick.kind === 'expired') {
      out = { reply: EXPIRED_REPLY, costUsd: 0 };
    } else if (pick.kind === 'many') {
      out = { reply: '승인할 제안이 여러 개예요. 카드의 [승인] 버튼으로 골라 주세요.', costUsd: 0 };
    }
  } else if (quick === 'reject') {
    if (pendingInSession.length === 1) {
      try {
        await rejectPlanChange(deps, uid, (pendingInSession[0] as PlanChange).change_id);
        out = { reply: '제안을 닫았어요. 진도는 그대로예요.', costUsd: 0 };
      } catch (error) {
        if (!(error instanceof CoachError)) throw error;
        out = { reply: error.messageKo, costUsd: 0 };
      }
    } else {
      out = { reply: '닫을 제안이 여러 개예요. 카드의 [거절] 버튼으로 골라 주세요.', costUsd: 0 };
    }
  } else if (quick === 'undo') {
    out = { ...(await undoReply(deps.db, uid, plan, progress)), costUsd: 0 };
  }

  if (out === null) {
    out = await llmTurn(deps, { uid, plan, progress, sessionId, today, text, nowMs: now.getTime() });
    const memory = extractMemoryRequest(text);
    if (memory !== null) out.memory = memory;
  }

  const final = out;
  const memoriesBefore = final.memory !== undefined ? (await listMemories(deps.db, uid)).length : 0;
  await deps.db.runTransaction(async (tx) => {
    const usage = final.costUsd > 0 ? await txReadUsage(tx, uid, today) : null;
    const ts = Timestamp.fromDate(deps.clock.now());
    if (final.change !== undefined) {
      txCreateValidated(tx, PlanChangeSchema, planChangeDocPath(uid, final.change.change_id), final.change);
    }
    const userMsg: CoachMessage = { message_id: newUlid(deps.clock), uid, coach_session_id: sessionId, role: 'user', text, change_id: null, created_at: ts };
    txCreateValidated(tx, CoachMessageSchema, coachMessageDocPath(uid, userMsg.message_id), userMsg);
    const coachMsg: CoachMessage = {
      message_id: newUlid(deps.clock),
      uid,
      coach_session_id: sessionId,
      role: 'coach',
      text: final.reply,
      change_id: final.change?.change_id ?? null,
      created_at: ts,
    };
    txCreateValidated(tx, CoachMessageSchema, coachMessageDocPath(uid, coachMsg.message_id), coachMsg);
    if (final.memory !== undefined && memoriesBefore < MAX_COACH_MEMORIES) txCreateMemory(tx, deps.clock, uid, final.memory);
    if (final.costUsd > 0) {
      txIncrementCoachUsage(tx, usage, { uid, date: today, accountKind: account.kind, now: deps.clock.now(), coachCostUsd: final.costUsd });
    }
  });
  return { coach_session_id: sessionId, reply: final.reply, ...(final.card !== undefined ? { card: final.card } : {}) };
}

async function undoReply(db: Db, uid: string, plan: Plan, progress: Progress): Promise<{ reply: string; card?: CoachCard }> {
  const approved = await listApprovedChanges(db, uid, plan.curriculum_id);
  const activeApproved = approved.filter((c) => c.status === 'approved' && c.reverted_at === null);
  let latest: PlanChange | null = null;
  for (const c of activeApproved) {
    if (latest === null || (c.decided_at?.toMillis() ?? 0) > (latest.decided_at?.toMillis() ?? 0)) {
      latest = c;
    }
  }
  if (latest !== null && latest.intent === 'add_topic') {
    const topic = plan.custom_topics.find((t) => t.change_id === latest.change_id);
    if (!topic) {
      return { reply: '방금 추가한 토픽을 찾을 수 없어요.' };
    }
    const base = loadCurriculum(plan.curriculum_id);
    const eff = nextEffectiveLesson(plan, progress, base);
    const topicEffIdx = topicEffectiveIndex(base, plan.custom_topics, topic.topic_id);
    const curIdx = Math.min(eff.raw, eff.lessons.length);
    if (topicEffIdx === null || curIdx > topicEffIdx) {
      return { reply: `'${topic.title_en}' 토픽은 이미 지나서 되돌릴 수 없어요. 학습 기록으로 남아요.` };
    }
    const textKo = `'${topic.title_en}' 토픽 추가를 되돌릴까요? (${CURRICULUM_LABEL_KO[plan.curriculum_id]} ${topicEffIdx + 1}과에서 빼기) ${CALENDAR_INVARIANT}`;
    return { reply: textKo, card: { kind: 'undo', change_id: latest.change_id, text_ko: textKo } };
  }
  const pick = previewUndo(approved, plan, progress);
  if (!pick.ok) return { reply: pick.reply };
  return { reply: pick.text_ko, card: { kind: 'undo', change_id: pick.change_id, text_ko: pick.text_ko } };
}

async function recentHistory(db: Pick<Db, 'list'>, uid: string, sessionId: string): Promise<Array<{ role: 'user' | 'coach'; text: string }>> {
  const docs = await db.list(coachMessagesCollectionPath(uid), { field: 'coach_session_id', op: '==', value: sessionId });
  return docs
    .map((d) => CoachMessageSchema.parse(d.data) as CoachMessage)
    .sort((a, b) => a.created_at.toMillis() - b.created_at.toMillis() || a.message_id.localeCompare(b.message_id))
    .slice(-COACH_HISTORY_LIMIT)
    .map((m) => ({ role: m.role, text: m.text }));
}

async function llmTurn(
  deps: CoachChatDeps,
  ctx: { uid: string; plan: Plan; progress: Progress; sessionId: string; today: string; text: string; nowMs: number },
): Promise<PendingWrite> {
  const [memories, history] = await Promise.all([listMemories(deps.db, ctx.uid), recentHistory(deps.db, ctx.uid, ctx.sessionId)]);
  const system = buildCoachSystemPrompt(ctx.plan, ctx.progress, memories, ctx.today);
  const messages = [...history, { role: 'user' as const, text: ctx.text }];
  let costUsd = 0;
  let toolResults: CoachToolResult[] = [];
  let result: Awaited<ReturnType<Llm['chatWithTools']>> | null = null;
  for (let round = 0; round < COACH_MAX_TOOL_ROUNDS; round += 1) {
    try {
      result = await deps.llm.chatWithTools({
        role: 'coach',
        system,
        messages,
        tools: [...COACH_TOOLS],
        ...(toolResults.length > 0 ? { toolResults } : {}),
      });
    } catch {
      if (costUsd > 0) return { reply: '코치 응답이 늦어지고 있어요. 잠시 뒤 다시 말씀해 주세요.', costUsd };
      throw coachUnavailable();
    }
    costUsd += Number.isFinite(result.cost_usd) && result.cost_usd > 0 ? result.cost_usd : 0;
    const calls = result.toolCalls.filter((c) => COACH_TOOLS.includes(c.name));
    if (calls.some((c) => isProposalTool(c.name))) break;
    const reads = calls.filter((c) => !isProposalTool(c.name));
    if (reads.length === 0 || round === COACH_MAX_TOOL_ROUNDS - 1) break;
    const next: CoachToolResult[] = [];
    for (const call of reads) {
      if (call.name === 'get_progress') {
        const live = liveProgressOf(ctx.plan, ctx.progress);
        next.push({
          name: call.name,
          args: call.args,
          result: {
            list: CURRICULUM_LABEL_KO[ctx.plan.curriculum_id],
            next_lesson_number: live.completed ? null : live.index + 1,
            next_lesson_title_en: live.completed ? null : live.lesson_title_en,
            total_lessons: live.lesson_count,
            lessons_per_call: ctx.plan.lessons_per_call,
            completed_calls: ctx.progress.completed_calls,
            curriculum_done: live.completed,
          },
        });
      } else {
        next.push({ name: call.name, args: call.args, result: await readMistakeStats(deps.db, ctx.uid, ctx.nowMs) });
      }
    }
    toolResults = [...toolResults, ...next];
  }
  if (result === null) throw coachUnavailable();
  const proposal = result.toolCalls.find((c) => isProposalTool(c.name));
  const modelText = result.text.trim().length > 0 ? result.text.trim() : FALLBACK_REPLY;
  if (proposal === undefined) return { reply: modelText, costUsd };

  const args = argsObject(proposal.args);
  if (args.intent === 'add_topic') return buildAddTopicReply(deps, ctx, args, costUsd);
  if (args.intent === 'switch_curriculum') return { reply: SWITCH_LIST_REPLY, costUsd };
  const built = buildProgressProposal(args as ProgressArgs, progressContextOf(ctx.plan, ctx.progress, ctx.today, ctx.text));
  if (built.type === 'proposal') {
    const ts = Timestamp.fromDate(deps.clock.now());
    const change: PlanChange = {
      change_id: newUlid(deps.clock),
      uid: ctx.uid,
      curriculum_id: ctx.plan.curriculum_id,
      intent: built.intent,
      status: 'proposed',
      before: built.before,
      after: built.after,
      summary_ko: built.summary,
      coach_session_id: ctx.sessionId,
      proposed_at: ts,
      decided_at: null,
      reverted_at: null,
    };
    return { reply: built.reply, card: { kind: 'proposal', change: toPlanChangeView(change) }, change, costUsd };
  }
  if (built.type === 'info') {
    return { reply: built.reply, card: { kind: 'info', title_ko: built.title, lines_ko: built.lines }, costUsd };
  }
  if (built.type === 'undo_request') return { ...(await undoReply(deps.db, ctx.uid, ctx.plan, ctx.progress)), costUsd };
  return { reply: built.reply, costUsd };
}

function buildAddTopicReply(
  deps: Pick<CoachChatDeps, 'clock'>,
  ctx: { uid: string; plan: Plan; progress: Progress; sessionId: string },
  args: Record<string, unknown>,
  costUsd: number,
): PendingWrite {
  if (ctx.plan.custom_topics.length >= CUSTOM_TOPICS_MAX) {
    return {
      reply: `이 목록에는 직접 추가한 토픽이 이미 ${CUSTOM_TOPICS_MAX}개 있어요. 하나를 되돌린 뒤 추가할 수 있어요.`,
      costUsd,
    };
  }
  const validated = validateTopicDraft(args);
  if (!validated.ok) {
    return {
      reply: '토픽 초안이 완성되지 않았어요. 영어 제목, 영어 목표, 영어 핵심 표현 1~5개가 모두 필요해요. 연습하고 싶은 주제를 다시 알려 주세요.',
      costUsd,
    };
  }
  const eff = nextEffectiveLesson(ctx.plan, ctx.progress, loadCurriculum(ctx.plan.curriculum_id));
  const curIdx = Math.min(eff.raw, eff.lessons.length);
  const ts = Timestamp.fromDate(deps.clock.now());
  const changeId = newUlid(deps.clock);
  const topicId = newUlid(deps.clock);
  const newTopic: CustomTopic = {
    topic_id: topicId,
    title_en: validated.draft.title_en,
    goal_en: validated.draft.goal_en,
    key_phrases_en: validated.draft.key_phrases_en,
    insert_after_index: curIdx - 1,
    change_id: changeId,
    added_at: ts,
  };
  const previewTopics = [...shiftForInsert(ctx.plan.custom_topics, curIdx), newTopic];
  const change: PlanChange = {
    change_id: changeId,
    uid: ctx.uid,
    curriculum_id: ctx.plan.curriculum_id,
    intent: 'add_topic',
    status: 'proposed',
    before: { custom_topics: ctx.plan.custom_topics },
    after: { custom_topics: previewTopics },
    summary_ko: `'${validated.draft.title_en}' 토픽을 바로 다음 과로 넣어요.`,
    coach_session_id: ctx.sessionId,
    proposed_at: ts,
    decided_at: null,
    reverted_at: null,
  };
  const view = toPlanChangeView(change);
  return {
    reply: `'${validated.draft.title_en}' 토픽을 바로 다음 과로 넣는 안을 준비했어요. ${CALENDAR_INVARIANT}. ${APPROVE_HINT}`,
    card: { kind: 'proposal', change: view, ...(view.topic !== undefined ? { topic: view.topic } : {}) },
    change,
    costUsd,
  };
}
