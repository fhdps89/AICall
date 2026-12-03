# ADR-003: 정상 종료 단일 판정 및 VERBATIM 복기 졸업 검증

- 상태: 구현됨(S3-2, Draft PR). 복기 프롬프트는 **초안 프롬프트로 구현**했고, **골든셋 10건 육안 승인은 V2 실통화 뒤**에 한다.
- 근거 문서: 설계서 v1.8 §4.1(통화 상태 머신·`qualified`), §4.2(실수 숙달 상태 머신·동일성·졸업 검증), §5(복기 원자 커밋), 업무지시서 v2.0 Part1 §3.2(SM-1·SM-2)·§3.3(API-16~20), Part2 S3-2

## 맥락

- 진도·강의 재료·졸업을 서로 다른 기준으로 세면 숫자가 어긋난다. 정상 통화 판정은 하나여야 한다.
- Live 실시간 전사는 문법을 고치고 한국어·말 막힘을 흘린다. 실수 탐지와 졸업 근거로 쓸 수 없다.
- 코치가 정답을 먼저 말하고 사용자가 따라 하면 「졸업」처럼 보인다(앵무새 졸업).
- 복기는 `/end` 요청과 `reviews/run`이 동시에 할 수 있다. 진도·실수가 두 번 세어지면 안 된다.
- S0-3 골든셋(현행 앱 통화 10건) 육안 승인이 S3-2의 의존이었으나, 현행 앱이 초기화되어 리뷰 화면이 없고 새 앱은 이전 통화기록을 이관하지 않는다(설계서). 그래서 승인을 없애지 않고 V2 실통화 뒤로 미룬다(2026-12-04 KST).

## 결정

1. **`qualified` 단일 판정.** `duration_sec >= 180 && status === 'ended'`(`user_hangup`·`limit_reached`)이고 자료(녹음·음성)가 있을 때만 `true`. 예외 없음. 판정은 복기 커밋 트랜잭션 안에서 한 번 한다.
2. **실수 탐지 원천은 VERBATIM 전사뿐.** `Transcript.source='live_fallback'`이면 복기 LLM을 부르지 않고 실수 탐지·졸업 0건, `STT_FAILED` 경보(하루·계정 종류당 1건으로 모임).
3. **복기 LLM 출력 검증.** `prompts/review.md`(S0-3 `review_draft.md` 기반) → `Llm.generateJson(role='review')` → Zod strict. 형식이 틀리면 한 번 더 부르고, 또 틀리면 복기 재시도 경로(+10·+20·+30분, 최종 `REVIEW_COMMIT_FAILED`)로 간다. 결과는 버퍼 폴더 `review_llm.json`에 캐시해 재시도 때 LLM을 다시 부르지 않는다.
4. **동일성 판정.** LLM 입력에 열린 실수 + 최근 30일 졸업 실수 + 제외한 실수(`mistake_id`, 원문, 정답, 유형)를 넣고 재발은 `repeated: [{mistake_id, evidence}]`로 받는다. 서버는 알려진 ID이고 `evidence`가 사용자 VERBATIM 발화(낱말 경계 부분 일치, 대소문자·문장부호 무시)에 있을 때만 받는다. 제외한 실수의 재발은 상태를 바꾸지 않고 새로 만들지도 않는다.
5. **졸업 조건(전부).** `qualified=true`, `self_correct`이고 1단계, `evidence`가 사용자 VERBATIM 발화에 있음, 그 발화 직전 AI 3턴 + 통화 전체 `system_nudge` 턴과 `natural_phrase`의 Containment(대명사·축약 정규화, `server/domain/parrot.ts`) `< 0.8`(정확히 0.8은 차단), `Transcript.source='verbatim_stt'`. 졸업은 통화의 `retrieval_targets` 대상에만 일어난다(강의·퀴즈는 졸업시키지 않는다).
6. **졸업이 아닌 결과.** 2단계 뒤 맞힘 또는 앵무새로 막힌 스스로 맞힘은 `unaided_retry=false`면 `due_call` 유지 + `unaided_retry=true`, 이미 `true`면 `due_lecture`. 실패는 `due_lecture`. 유도 안 됨·결과 없음은 `due_call` 유지 + `retrieval_missed=true`. 증거가 전사에 없는 스스로 맞힘은 이번 시도를 세지 않는다. `qualified=false`면 대상 상태·`unaided_retry`·`last_tested_*`를 바꾸지 않는다.
7. **신규 실수·물어본 표현.** 신규 실수는 중요도 순 최대 5개(넘치는 것은 건수만 로그), 증거 없는 항목·주입 턴 뒤 사용자 2턴 안의 `blocked`(「다시 말해 보기」에서 막힘)·기존 실수와 원문이 같은 항목은 만들지 않는다. 영어 표현을 묻는 의문 발화는 `AskedPhrase`(통화당 5건, ULID), LLM이 `korean_fallback`으로 적어도 묻는 말 꼴이면 물어본 표현으로 옮긴다. 새 실수의 `origin`은 `qualified ? normal_call : interrupted`.
8. **재발.** 정상 통화에서만 반영한다: `repeat_count`+1·`last_recurred_at`, `graduated`면 `due_lecture`, `origin=interrupted`면 `normal_call`로 승격.
9. **원자 커밋.** `runTransaction` 하나에서 읽기(통화 → 대상·재발 실수 → 정상 통화면 `Progress`·`Plan`)를 모두 끝낸 뒤 쓰기(통화 복기 필드, `Transcript`, `Mistake` 변경·신규, `AskedPhrase`, `Progress`)를 한다. `status === 'reviewed'`면 아무것도 쓰지 않는다. 쓰기 전 Zod strict 검증, 실패는 던진다. `Plan`은 PlanModule이 준 읽기 함수(`txReadPlan`)로만 읽는다(ReviewModule 소스에는 Plan 경로가 없다). `Progress.completed_calls`+1, `completed_lesson_count`+`Plan.lessons_per_call`, `last_normal_call_at`=통화 종료 시각.
10. **원가.** `review_cost_usd`=복기 LLM 원가(모든 시도 합), `cost_usd`=`live_cost_usd`+STT+복기. S3-1에서 `review_cost_usd`에 STT 원가가 들어가던 것을 바로잡았다.
11. **사용자 편집.** `natural_phrase`·`reason_ko` 수정(API-17)과 제외(API-18)만. 내보내기(API-19)는 `format: 'onecall.mistakes.v1'` 표준 JSON(상태 이력 포함). 남의 실수는 404, 다시 제외는 409.

## 결과

- 골든셋 10건 육안 승인 전이라 프롬프트 품질(정답 표현 수준·분류 정확도)은 확인되지 않았다. V2 실통화 뒤 승인 절차를 거쳐 `prompts/review.md`를 확정한다.
- 정상 통화의 새 항목이 끊긴 통화에서 나온 실수와 원문이 같으면 새로 만들지 않고 넘긴다. 승격은 LLM이 `repeated`로 지목할 때만 일어난다.
- 에뮬레이터 동시성 시험은 `npm run test:emu`(Java 필요)로 따로 돈다.
