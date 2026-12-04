import type { CoachState, CustomTopicView } from '../../../shared/types/api.js';
import type { Account, PlanChange, Progress } from '../../../shared/types/entities.js';
import type { Clock } from '../../adapters/clock.js';
import { isOpenCard } from '../../domain/coach/proposalGate.js';
import { weekdayKey } from '../../domain/coach/progressAdjust.js';
import { loadCurriculum } from '../../domain/curricula.js';
import { nextEffectiveLesson } from '../../domain/lessonPace.js';
import type { Db } from '../../lib/firestore.js';
import { kstDate } from '../../lib/kstDate.js';
import { PlanChangeSchema, PlanSchema, ProgressSchema } from '../../lib/schema/index.js';
import { progressDocPath } from '../review/progressDefaults.js';
import { planDocPath } from './defaults.js';
import { CURRICULUM_LABEL_KO } from './live.js';
import { listMemories } from './memory.js';
import { planChangesCollectionPath } from './paths.js';
import { toCoachMemoryView, toGateChange, toPlanChangeView } from './views.js';

/** 마지막 정상 통화 날(KST)에서 이만큼 지나면 결석 배너. */
export const ABSENT_DAYS = 2;

function daysBetween(fromKst: string, toKst: string): number {
  return Math.round((Date.parse(`${toKst}T00:00:00Z`) - Date.parse(`${fromKst}T00:00:00Z`)) / 86_400_000);
}

/** 2일 결석·일요일 주간 리뷰 인사(결석이 우선). 정상 통화가 한 번도 없으면 결석으로 보지 않는다. */
export function coachGreeting(progress: Pick<Progress, 'last_normal_call_at'>, now: Date): CoachState['greeting'] {
  const today = kstDate(now);
  if (progress.last_normal_call_at !== null) {
    const gap = daysBetween(kstDate(progress.last_normal_call_at.toDate()), today);
    if (gap >= ABSENT_DAYS) {
      return { kind: 'absent_2d', text_ko: `${gap}일째 통화가 없었어요. 오늘 5분만 해 볼까요? 진도는 그대로 기다리고 있어요.` };
    }
  }
  if (weekdayKey(today) === 'sun') {
    return { kind: 'sunday_review', text_ko: '일요일이에요. 이번 주 통화와 실수를 같이 돌아보고 다음 주 속도를 정해 볼까요?' };
  }
  return { kind: 'none', text_ko: '' };
}

/**
 * API-36 `GET /api/coach/state`(쓰기 0). 열린 카드(대기 + 10분 안), 기억, 배너, 인사를 돌려준다.
 * 배너 우선순위: 활성 목록을 다 마쳤으면 `list_completed`, 열린 카드가 있으면 `pending_card`, 아니면 `none`.
 */
export async function readCoachState(db: Pick<Db, 'get' | 'list'>, clock: Clock, account: Account): Promise<CoachState> {
  const uid = account.uid;
  const curriculumId = account.active_curriculum;
  const [planDoc, progressDoc, proposedDocs, memories] = await Promise.all([
    db.get(planDocPath(uid, curriculumId)),
    db.get(progressDocPath(uid, curriculumId)),
    db.list(planChangesCollectionPath(uid), { field: 'status', op: '==', value: 'proposed' }),
    listMemories(db, uid),
  ]);
  const plan = PlanSchema.parse(planDoc);
  const progress = ProgressSchema.parse(progressDoc);
  const now = clock.now();
  const open = proposedDocs
    .map((d) => PlanChangeSchema.parse(d.data) as PlanChange)
    .filter((c) => c.curriculum_id === curriculumId && isOpenCard(toGateChange(c), now.getTime()))
    .sort((a, b) => a.proposed_at.toMillis() - b.proposed_at.toMillis());
  const eff = nextEffectiveLesson(plan, progress, loadCurriculum(curriculumId));
  const curIdx = Math.min(eff.raw, eff.lessons.length);
  const customTopics: CustomTopicView[] = eff.lessons
    .filter((lesson) => lesson.source === 'custom' && lesson.topic_id !== null)
    .map((lesson) => {
      const topic = plan.custom_topics.find((t) => t.topic_id === lesson.topic_id);
      return {
        change_id: topic?.change_id ?? '',
        title_en: lesson.title_en,
        goal_en: lesson.goal_en,
        key_phrases_en: [...lesson.key_phrases_en],
        lesson_number: lesson.index + 1,
        revertable: curIdx <= lesson.index,
      };
    })
    .filter((t) => t.change_id !== '');
  const banner: CoachState['banner'] = eff.completed
    ? { kind: 'list_completed', text_ko: `${CURRICULUM_LABEL_KO[curriculumId]} 목록을 모두 마쳤어요. 설정에서 다른 목록으로 바꿀 수 있어요.` }
    : open.length > 0
      ? { kind: 'pending_card', text_ko: `승인을 기다리는 제안이 ${open.length}개 있어요.` }
      : { kind: 'none', text_ko: '' };
  return {
    open_cards: open.map(toPlanChangeView),
    memories: memories.map(toCoachMemoryView),
    custom_topics: customTopics,
    banner,
    greeting: coachGreeting(progress, now),
  };
}
