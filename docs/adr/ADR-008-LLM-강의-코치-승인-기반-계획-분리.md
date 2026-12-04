# ADR-008: LLM 강의 코치, 승인 기반 계획 분리

- 상태: 제안 (Draft PR, 찬식님 확인 대기)
- 단계: S5b-1
- 근거 문서: 설계서 v1.8 §6-1, 업무지시서 v2.0 Part1 §3.3(API-31~36)·§3.4(`CoachState`, `Llm.chatWithTools`), Part3 S5b-1, TG 4512 5-1(레벨)

## 맥락

- 구 앱(AICall last-V1 `b167296`)은 코치가 클라이언트 `db.ts`의 `applyPlanChange`·`revertPlanChange`로 계획을 직접 썼다. 다수 트랙·QA 미리보기 분기가 섞였고, 진도 위치와 계획이 한 문서에 함께 있어 복기(정상 통화)와 코치 변경이 같은 값을 다퉜다.
- V2는 진도를 두 문서로 나눈다. `Plan`(PlanModule 소유: 기준점 `anchor_lesson_index`·`anchor_completed_calls`, 속도 `lessons_per_call`)과 `Progress`(ReviewModule 소유: `completed_calls`). 다음 과는 저장하지 않고 `lessonPace.nextLessonIndex`가 계산한다(`anchor + max(0, calls − anchor_calls) × pace`, 마지막 과에서 멈춤).
- 코치는 LLM이 판단하지만, 계획 변경은 사용자가 확인한 것만 남아야 한다.

## 결정

1. **쓰기 경로는 PlanModule 하나다.** `server/modules/plan/{approve,reject,revert,memory,coachChat}.ts`만 `Plan`·`PlanChange`·`CoachMemory`·`CoachMessage`와 `usage_daily.coach_msgs`·`coach_cost_usd`를 쓴다. 코치 경로의 `Progress` 쓰기는 0이다. 클라이언트에는 계획 직접 쓰기가 없다(정적 시험이 `applyPlanChange`·`revertPlanChange`·Firestore import를 막는다).
2. **모델 도구는 4개뿐이고 모두 제안·읽기 전용이다.** `propose_plan_change`, `propose_progress_adjust`, `get_progress`, `get_mistake_stats`(`COACH_TOOLS`, `server/adapters/llm.ts`). 쓰기 도구는 없다. 읽기 도구는 서버가 실행해 결과를 같은 대화에 돌려준다(최대 2회). 제안 도구는 `PlanChange{status:'proposed'}`만 만든다.
3. **의도는 5가지다.** `postpone`(데이터 변경 없이 안내 카드), `pull_forward`(1~7과, 한 번), `set_lesson`(1부터 세는 과 번호), `set_pace`(1~3), `undo`. `switch_curriculum`은 없다(목록 전환은 설정 화면 API-05). `add_topic`은 S5b-2에서 만든다. 이번 단계에서는 안내만 하고 카드를 만들지 않는다.
4. **승인 = 새 기준점.** API-32는 한 트랜잭션에서 제안·Plan·Progress를 읽고(Read-Before-Write), 지금 계산한 위치와 지금 `completed_calls`를 새 기준점으로 쓴다. `set_pace`도 위치를 지금 자리로 다시 잡아 지난 통화에 새 속도가 소급되지 않는다. `before`는 승인 순간 실제 Plan 값, `after`는 적용 값이다. 경합하면 트랜잭션이 다시 돌고 `isStaleProgressChange`를 다시 본다. 위치를 바꾸는 제안은 위치가, 속도 제안은 속도가 바뀌었으면 409 `STALE`이다.
5. **카드 수명 10분.** 빠른 답(「응」)은 같은 대화(`coach_session_id`) 카드이면서 만든 지 10분 이내일 때만 받는다. 10분 경계는 포함(정확히 10분은 통과, 1ms 뒤 만료). 버튼 승인도 10분이 지나면 409 `EXPIRED`다. 거절은 만료와 상관없이 받는다.
6. **되돌리기는 가장 최근 승인 변경 하나만, 그 변경이 바꾼 항목만.** `pickUndoTarget`이 고른다. 위치 변경은 그 뒤 정상 통화가 있었으면 409 `STALE`(진도가 뒤로 가므로)이다. 속도 변경은 지금 위치를 기준점으로 다시 잡고 속도만 되돌린다.
7. **구글 캘린더 호출 0건.** 코치 문구에는 「구글 캘린더 「영어 코치」 일정은 바뀌지 않습니다」(`CALENDAR_INVARIANT`)를 싣는다. 캘린더 API 참조는 정적 시험이 막는다.
8. **기억.** 사용자가 「…기억해 줘」라고 말한 내용만 남긴다(모델에 쓰기 권한 없음, 계정당 20개 [제안치]). 다음 채팅 프롬프트는 남은 문서만 읽으므로 API-35로 지운 항목은 바로 빠진다.
9. **레벨은 참고만.** `levelEstimate.ts`가 최근 30일 실수(사용자가 지운 것 제외)의 유형별 건수·졸업률로 `A2 | B1_low | B1_high | B2`를 계산한다. 값은 `get_mistake_stats` 결과에만 들어간다. Firestore 저장, 화면 표시, 진도 연동은 모두 0건이다. 기준값(30일, 표본 5건, 막힘 비율 0.5·0.25, B2 졸업률 0.5·「너무 단순」 0.5)은 [제안치]다.
10. **상한·원가.** 코치 의존성이 있는 서버에서 모든 코치 메시지는 LLM 앞에서 `admitCoachMessage`(S5-3, 40건 [제안치], 429 `CAP_COACH`)를 거친다. 모델 원가는 같은 날 `usage_daily.coach_cost_usd`에 더한다.
11. **`Plan.weekly_pattern` 형식 확정.** 7개 요일 키(`mon`…`sun`) 불리언 객체(strict) 또는 `null`(매일)이다. 표시·다음 수업일 안내에만 쓰고 진도 계산에는 쓰지 않는다.
12. **`CoachState.greeting` 추가.** §3.4 `CoachState`에 `greeting{kind: none | absent_2d | sunday_review, text_ko}`를 더했다. 마지막 정상 통화가 KST로 2일 이상 전이면 결석 인사, 아니면 일요일(KST)에 주간 리뷰 인사를 낸다. 쓰기는 0이다.

## 결과

- 모델이 잘못 판단해도 계획은 사용자가 승인한 카드로만 바뀐다. 진도 계산 원천은 Plan 기준점과 Progress `completed_calls` 두 값으로 남는다.
- 정상 통화 복기와 승인이 겹치면 STALE로 다시 묻는다. 사용자는 이때 한 번 더 요청해야 한다.
- 레벨 기준값은 PR 보고서의 고정 입력 결과표를 찬식님이 확인한 뒤 정한다.
- 남은 일: `add_topic`·`custom_topics`(S5b-2), 실제 Gemini 함수 호출 품질 실측(EL·찬식님 test 계정), Firestore 에뮬레이터 경합 시험은 `tests/emu/coachApprove.emu.test.ts`(동시 승인·승인과 복기 경합)로 확인했다.
