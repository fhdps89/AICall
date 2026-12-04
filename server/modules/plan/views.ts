import type { CoachMemoryView, PlanChangeView, TopicPreview } from '../../../shared/types/api.js';
import type { CoachMemory, PlanChange } from '../../../shared/types/entities.js';
import type { GateChange } from '../../domain/coach/proposalGate.js';
import type { UndoCandidate } from '../../domain/coach/progressAdjust.js';

function pick<T extends Partial<PlanChange['before']>>(snapshot: T): PlanChangeView['before'] {
  return {
    ...(snapshot.anchor_lesson_index !== undefined ? { anchor_lesson_index: snapshot.anchor_lesson_index } : {}),
    ...(snapshot.anchor_completed_calls !== undefined ? { anchor_completed_calls: snapshot.anchor_completed_calls } : {}),
    ...(snapshot.lessons_per_call !== undefined ? { lessons_per_call: snapshot.lessons_per_call } : {}),
  };
}

function topicPreviewOf(change: PlanChange): TopicPreview | null | undefined {
  if (change.intent !== 'add_topic') return undefined;
  const found = change.after.custom_topics?.find((t) => t.change_id === change.change_id);
  if (!found) return null;
  return {
    title_en: found.title_en,
    goal_en: found.goal_en,
    key_phrases_en: [...found.key_phrases_en],
  };
}

export function toPlanChangeView(change: PlanChange): PlanChangeView {
  const topic = topicPreviewOf(change);
  return {
    change_id: change.change_id,
    curriculum_id: change.curriculum_id,
    intent: change.intent,
    status: change.status,
    before: pick(change.before),
    after: pick(change.after),
    ...(topic !== undefined ? { topic } : {}),
    summary_ko: change.summary_ko,
    coach_session_id: change.coach_session_id,
    proposed_at: change.proposed_at.toDate().toISOString(),
    decided_at: change.decided_at ? change.decided_at.toDate().toISOString() : null,
    reverted_at: change.reverted_at ? change.reverted_at.toDate().toISOString() : null,
  };
}

export function toCoachMemoryView(memory: CoachMemory): CoachMemoryView {
  return { memory_id: memory.memory_id, kind: memory.kind, content: memory.content, created_at: memory.created_at.toDate().toISOString() };
}

export function toGateChange(change: PlanChange): GateChange {
  return {
    change_id: change.change_id,
    status: change.status,
    proposed_at_ms: change.proposed_at.toMillis(),
    coach_session_id: change.coach_session_id,
  };
}

export function toUndoCandidate(change: PlanChange): UndoCandidate {
  return {
    change_id: change.change_id,
    intent: change.intent,
    status: change.status,
    decided_at_ms: change.decided_at ? change.decided_at.toMillis() : 0,
    reverted: change.reverted_at !== null,
    before: change.before,
    after: change.after,
  };
}
