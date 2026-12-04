import { Router } from 'express';
import { z } from 'zod';
import { loadCurriculum } from '../domain/curricula.js';
import { effectiveLessonCount, nextLessonIndex } from '../domain/lessonPace.js';
import type { RequestLogLocals } from '../lib/firestore.js';
import { PlanSchema, ProgressSchema } from '../lib/schema/index.js';
import { hasConsent } from '../modules/account/consent.js';
import { dailyCallLimitSec, readUsage, remainingCallSec } from '../modules/call/dailyLimit.js';
import { kstDate } from '../lib/kstDate.js';
import { markSeenToday } from '../modules/account/seen.js';
import { toAccountView } from '../modules/account/view.js';
import { planDocPath } from '../modules/plan/defaults.js';
import { progressDocPath } from '../modules/review/progressDefaults.js';
import type { HomeResponse } from '../../shared/types/api.js';
import { accountOf, requestDb } from './context.js';
import type { AppDeps } from './deps.js';
import { validationFailed, wrap } from './errors.js';

const SeenBody = z.object({ t_home_ready_ms: z.number().finite().nonnegative() }).strict();

/**
 * API-07 GET /api/home(HTTP 왕복 1회, 쓰기 0건, 읽기 계정 외 3건: 목록·진도·오늘 사용량)과 API-08 POST /api/home/seen. 세션 검사 뒤에 /api 아래로 마운트한다.
 */
export function createHomeRouter(deps: Pick<AppDeps, 'db' | 'clock'>): Router {
  const router = Router();

  router.get(
    '/home',
    wrap(async (_req, res) => {
      const account = accountOf(res);
      const db = requestDb(res, deps.db);
      const curriculumId = account.active_curriculum;
      const [planDoc, progressDoc, usage] = await Promise.all([
        db.get(planDocPath(account.uid, curriculumId)),
        db.get(progressDocPath(account.uid, curriculumId)),
        readUsage(db, account.uid, kstDate(deps.clock.now())),
      ]);
      // 가입 때 두 목록 모두 만들어지므로 없으면 데이터 이상이다(500).
      const plan = PlanSchema.parse(planDoc);
      const progress = ProgressSchema.parse(progressDoc);

      const lessons = loadCurriculum(curriculumId);
      const pace = nextLessonIndex(plan, progress, effectiveLessonCount(lessons.length, plan.custom_topics));
      // TODO(S5b-1): 끼워 넣은 사용자 주제(custom_topics)가 있으면 유효 과 목록(effectiveLessons)에서 제목을 찾는다.
      //   add_topic이 생기기 전(S1-3)에는 custom_topics가 항상 비어 있어 기본 목록 제목만 쓴다.
      const title = pace.completed || plan.custom_topics.length > 0 ? null : (lessons[pace.index]?.title_en ?? null);

      const body: HomeResponse = {
        account: toAccountView(account),
        active_curriculum: curriculumId,
        next_lesson_index: pace.index,
        lesson_title_en: title,
        // 홈 lecture_today 연결은 S4-3 범위 밖이다. 연결하기 전까지 null.
        lecture_today: null,
        // S2-2 하루 통화 상한: 상한 - (사용분 - 보상분). 시작 횟수 상한은 S5-3.
        usage_remaining_sec: remainingCallSec(dailyCallLimitSec(account.kind), usage),
        consent_required: !hasConsent(account),
        curriculum_done: pace.completed,
      };
      res.status(200).json(body);
    }),
  );

  // API-08: 그날 첫 호출만 last_seen_date 1건 쓰기, 같은 날 두 번째부터 0건(트랜잭션 안에서 읽고 조건부로 쓴다). t_home_ready_ms는 요청 로그에 남긴다.
  router.post(
    '/home/seen',
    wrap(async (req, res) => {
      const body = SeenBody.safeParse(req.body);
      if (!body.success) {
        throw validationFailed();
      }
      const account = accountOf(res);
      const locals = res.locals as RequestLogLocals;
      locals.logExtra = { ...locals.logExtra, t_home_ready_ms: Math.round(body.data.t_home_ready_ms) };
      await markSeenToday(requestDb(res, deps.db), deps.clock, account.uid);
      res.status(204).end();
    }),
  );

  return router;
}
