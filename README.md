# One Call English — AI 1:1 전화영어 (옛 이름: 오늘도 한 통)

> **버전**: `v2.10.0` (빌드 표기 `20261110-multilingual-HHmm`, `server.ts` 수정 시각에서 자동 계산) | **최종 갱신**: 2026-11-21 (KST)
> **기준 기획**: [`docs/plan/implementation_plan_v4.md`](./docs/plan/implementation_plan_v4.md) Part B · 진행 가이드 [`docs/plan/ai-studio-build-guide.md`](./docs/plan/ai-studio-build-guide.md)
> 아키텍처와 버전 기록: [`PROJECT_CONTEXT.md`](./PROJECT_CONTEXT.md) · 상세 변경 기록: [`docs/history/changelog.md`](./docs/history/changelog.md) · 최근 전체 코드 리뷰: [`docs/reviews/2026-11-full-code-review.md`](./docs/reviews/2026-11-full-code-review.md) · 안드로이드 실기기 QC 체크리스트: [`docs/qc/2026-11-android-qc-checklist.html`](./docs/qc/2026-11-android-qc-checklist.html)

AI 튜터와 영어로 통화하고, 통화에서 **틀린 말을 틀린 그대로 기록**한 뒤, 아침 강의·퀴즈로 복습하고, 복습 단계를 올려 가며 졸업시키는 "실수 루프" 앱입니다. 지금은 1인 테스트판(웹)입니다.

## 지금 되는 것

| 단계 | 기능 | 주요 파일 |
|---|---|---|
| 1단계 | Google 로그인(허용된 1개 계정만), Firestore·Cloud Storage | `src/services/firebase/`, `firestore.rules`, `server/auth.ts` |
| 1단계 | 4개 목표(OPIc AL·필리조선소 업무·미국/호주 여행·Bluey 듣기)와 요일 루틴, 오늘 수업 카드(아침 강의를 홈 루프에 노출, 진도 변경은 확인 시트에서 확정) | `src/data/defaultGoals.ts`, `src/ui/home/` |
| 1단계 | 트랙을 끝까지 마치면 홈 오늘 수업 카드가 「트랙 완료」 카드로 바뀌고(「불러오는 중」에서 멈추지 않음) 「1과부터 다시 시작」·「다른 트랙 선택」을 고를 수 있음. 설정의 「진도 다시 설정」은 현재 진도로 열리고 취소할 수 있으며 바꾼 트랙만 한 번에 저장. 시험 D-14~7 모의고사 제안은 시험일까지 승인할 수 있고 변경 이력에서 거절 가능 | `src/ui/home/HomeScreen.tsx`, `src/ui/onboarding/`, `src/data/lessonPace.ts` |
| 1단계 | 실시간 통화 `gemini-3.8-live`: 임시 토큰 직접 연결(토큰은 모델만 잠그고 지시서는 앱이 보냄, `lockAdditionalFields: []`, 2026-12-01) → 실패 시 서버 중계, 세션 재개, 재연결(5번 실패하면 멈추고 안내), 대화 기록 압축 12k/6k(턴마다 다시 청구되는 이전 대화를 6천~1만 2천 토큰으로 유지, 2026-11-27). 긴 통화에서 앞부분 교정을 잊지 않도록 짧은 교정 메모를 다시 넣음. 따옴표 없는 다시 말하기와 "You can say …" 같은 힌트도 잡음(기본 켜짐, 설정 → AI 목소리 또는 `?correctionMemo=off`, 2026-11-28). 통화마다 새 연결 객체라 앞 통화가 섞이지 않음. `?qa=1`이면 통화 끝 `[live-usage]` 줄(`peakPrompt=`·`ctx=` 포함)을 `<html data-live-usage>`에도 남김 | `src/services/providers/geminiLiveProvider.ts`, `server.ts` `/live` |
| 시험 | 구글 스트리밍 시험 통화(기본 꺼짐, 설정 → 고급 설정 보기 → 개발자: 모델·보안에서 켬): `gemini-3.5-transcribe-live` 받아쓰기 → 답변 A `gemini-3.8-flash`(thinking low, 2026-11-27 확정·기본) 또는 비교용 B `gemini-3.5-flash-lite`(thinking minimal) → `gemini-3.8-flash-tts` 스트리밍 음성(턴마다 합성 요청 1~2개; QA 비교용 `?pocTts=lite`면 각 턴 첫 구간만 `gemini-3.8-flash-lite-tts`). A/B는 같은 탭 선택 또는 주소 `?pocText=a|b`(기본 A). 8초 안에 안 되면 기본 엔진으로 연결, 비용은 「시험 통화 비용 A」·「시험 통화 비용 B」로 따로 표시. `?qa=1`에서는 `[poc]` 줄을 `console.warn`으로도 내고 마지막 `[poc-summary]`·`[poc-usage]`를 `<html data-poc-summary>`·`data-poc-usage`에 남긴다 | `server/cascadeSession.ts`, `src/services/providers/cascadePocProvider.ts`, `server.ts` `/api/gemini/cascade` |
| 1단계 | 10초 조각 녹음(IndexedDB 먼저 저장 → Storage 업로드, 통화 마지막 조각까지 포함; 서버 중계로만 올라간 조각은 복기 저장까지 기기에 보관), 1분 단위 임시 받아쓰기(기본 꺼짐, 설정에서 켜기), 끊긴 통화 복구 | `src/services/recording/` |
| 1단계 | 통화 후 복기: 녹음을 1분 WAV로 합쳐 `gemini-3.5-transcribe` VERBATIM 받아쓰기 → `gemini-3.8-flash` 복기(`myPhrase`는 틀린 그대로). 받아쓰기에서 확인되지 않은 항목은 별도 표시만 하고 복습·퀴즈에 넣지 않으며, 복기 저장이 실패하면 상단 배너에서 다시 저장할 수 있음. "내가 한 말 아님" 신고 시 그 실수는 복습 목록에서 빠짐. 다시 복기해도 중복·진도 후퇴 없음. 복기 화면에서 이번 통화 성과(졸업·재복습·다음 수업 진행)도 함께 표시 | `src/services/review/reviewPipeline.ts`, `/api/review` |
| 1단계 | 짧은 통화는 진도를 올리지 않음: 받아쓰기가 있어도 통화 3분 미만이고 내 발화가 4턴 미만이면 같은 과를 유지하고, 복기 화면에 「짧은 통화라 같은 과를 유지했어요」를 표시(실수 저장·복기는 그대로) | `src/services/review/reviewRules.ts`, `src/services/review/persistReview.ts` |
| 1단계 | Keep 실수 목록 붙여넣기 가져오기, 사용량·예상 비용(공식 단가 기준, Live는 실측 `usageMetadata` 토큰 우선·없으면 컨텍스트 재과금 추정, 받아쓰기는 실제 호출 분, 강의 TTS 오디오 토큰), 받아쓰기 품질 시험(개발자 메뉴) | `src/ui/keep/`, `src/ui/settings/UsagePanel.tsx`, `src/ui/sttBench/` |
| 2단계 | 간격 반복(1→3→7→14일, 보류, 졸업)과 퀴즈(말하기/타이핑, `gemini-3.8-flash` 채점). 퀴즈 통과·강의 청취·통화에서 맞게 쓰기는 한 단계씩 올리고 졸업은 14일 단계에서만, 퀴즈 오답은 1일차로 되돌림 | `src/services/firebase/db.ts`, `src/ui/quiz/` |
| 2단계 | 아침 강의(대본 `gemini-3.8-flash`, 2인 음성 `gemini-3.8-flash-tts`, 답 전 3초 무음). 강의 음성은 조각의 첫 시도에만 Flex 등급(50% 단가)을 20초까지 시도하고, 실패하거나 느리면 30분 동안 일반 등급으로 돌린다(재시도·다시 만들기는 처음부터 일반 등급, `LECTURE_TTS_FLEX=off`로 끔). 한 조각이 600자를 넘으면 줄 경계에서 잘라 여러 번에 나눠 읽힌다(긴 본문 하나가 90초 제한을 넘겨 실패하던 문제). 조각 하나가 실패해도 끝난 조각은 버리지 않고(재시도 시간 90→150→210초, 작업 시간 안에서만) 실패한 조각만 다시 만들며, 끝난 조각은 암호화해 Firestore에도 저장해 서버가 재시작돼도 이어 만듭니다(`firestore.rules`의 `seg` 규칙을 Firebase 콘솔에서 게시해야 켜지며, 게시 전에는 로컬 캐시만 씁니다). 서버 재시작으로 멈추면 "다시 만들기" 안내. 아침 강의 대본은 하루 최대 2회(환경변수 `LECTURE_DAILY_GEN_CAP`)까지만 새로 만듭니다. 대본을 재사용하는 음성 다시 만들기는 이 횟수에 넣지 않고 하루 8회(`LECTURE_DAILY_REBUILD_CAP`)와 과금 호출 합계(상한×40회)로 따로 막으며, 시간 초과 같은 일시 실패는 30초 → 5분 → 30분 순서로 다시 시도합니다. 서버가 죽어 남은 잠금은 150초 안에 풀립니다. 그 뒤로는 백업 복원만 하며, 이유는 피드 `today/diag.json`의 `genSkipReason`에서 볼 수 있습니다. | `server/lecture.ts`, `server/lectureGenGuard.ts`, `src/ui/lecture/` |
| 2단계 | 그록봇 피드: `/feed/{비밀키}/today` 주소로 오늘 강의 상태·음성 링크 제공. 강의를 다시 만드는 동안에도 기존 강의 음성 링크가 유지되고(`regenerating: true`), 다시 만들기가 실패해도 기존 강의가 남는다; 텔레그램으로 이미 발송된 강의는 다음 앱 동기화 때 들은 것으로 처리돼 복기 항목이 한 단계 올라간다(앱에서 이미 들었으면 중복 없음) | `server/feed.ts`, `src/ui/settings/FeedSettingsPanel.tsx` |
| 3단계 | 텍스트 코치: 일정·시험일 변경 제안 카드(승인 전에는 바뀌지 않음, 적용 전 형식 검사), 되돌리기(바꾼 항목만), 코치 메모 | `src/ui/coach/CoachModal.tsx`, `src/data/planValidation.ts`, `/api/coach/chat` |
| 3단계 | 개인화·통화 품질(2026-11-29): 복기 결과가 다음 통화의 「Recent weak points」로 자동 들어가고(직접 쓴 값이 있으면 그 값 우선), 프롬프트·과 목록 개선이 진도를 그대로 둔 채 기존 사용자에게도 반영됨. Bluey·호주 여행 과는 호주 억양 연습이 가능. 설정에서 시간대(예: 필라델피아)를 고르면 요일 루틴·오늘 트랙이 그 시간대로 바뀜(아침 강의 발송은 한국 시간 그대로). 통화 중 GoAway 때 문장 중간에 끊지 않고, 재연결이 계속 실패하면 「끝내고 복기」를 고를 수 있음. 복기 화면에 「추가로 찾은 표현」과 「이건 내가 한 말이 아니에요」 신고 추가 | `src/data/weakPoints.ts`, `src/data/timeZone.ts`, `src/services/providers/liveReconnect.ts`, `src/ui/review/ReviewModal.tsx` |
| 3단계 | 마무리 정리(2026-11-29): 일시중지한 트랙은 트랙 고르기에서 빠지고, 통화에는 지금 트랙의 복습 실수가 먼저 들어감. 진도를 확인하는 중에 과를 바꾸면 조용히 닫히지 않고 안내가 뜸. 「다했어요」·「모범답안」 버튼은 OPIc가 아닌 트랙에서 회화 연습 문구로 나옴. 통화를 끝내면 바로 연결이 끊기고 저장됨. 설정의 알림 주소는 열자마자 보이고, 일주일 지난 강의 백업은 자동 정리 | `src/services/mistakes/hideReported.ts`, `src/services/providers/controlCommandPrompt.ts`, `server/feedPrune.ts` |
| 3단계 | 통화 없는 날(2026-11-30): 직전 강의 이후 통화로 만든 새 실수가 없으면 아침 강의를 만들지도, 텔레그램으로 보내지도 않음(복습 실수만으로는 만들지 않음). 앱에서 직접 만들기·「다시 만들기」는 그대로 | `server/feed.ts` |
| 3단계 | 통화 영어 고정·과 고정(2026-11-30): 튜터는 한국어를 알아듣되 모든 답을 영어로만 하고(프롬프트 맨 위 규칙, `gemini-3.8-live`는 언어 코드 지정을 지원하지 않아 시스템 지시로 고정), 오늘 과로 바로 시작하며 주제·장면을 묻지 않음(첫 턴 지시에 과 제목 포함, 통화 프롬프트에서 장면 고르기 문구 제거). 영어 규칙 첫 줄은 Live API 권장 문구 `RESPOND IN ENGLISH. YOU MUST RESPOND UNMISTAKABLY IN ENGLISH.`, 글 답변 턴마다 「reply in English only」를 붙이고 통화 프롬프트에서 앱이 만든 한국어(목표 설명·복습 이유)를 뺌 | `src/data/lessonPromptBuilder.ts`, `src/services/providers/geminiLiveProvider.ts`, `src/ui/call/NewCallScreen.tsx`, `src/ui/call/micCheck.ts` |

## 모델

모델 이름은 [`src/config/models.ts`](./src/config/models.ts) 한 곳에서만 정합니다(앱과 서버 모두 이 파일을 씀).

| 용도 | 모델 |
|---|---|
| 실시간 통화 | `gemini-3.8-live` |
| 복기·퀴즈 채점·강의 대본·코치·Keep 분석 | `gemini-3.8-flash` |
| 기록용 받아쓰기 | `gemini-3.5-transcribe` (VERBATIM) |
| 아침 강의 음성 | `gemini-3.8-flash-tts` |
| 복기 화면 "발음 듣기" | `gemini-3.8-flash-lite-tts` |

## v2.10.0에서 바뀐 것 (2026-11-21 KST, P0 실기기 QC 후속 묶음)
- 모바일 핀치 줌을 허용하고, 복기·강의·코치 화면의 텍스트 선택·복사를 허용했습니다(통화 화면의 오터치 방지용 `select-none`은 유지).
- 앱 기본 배경, 오버스크롤, PWA 스플래시(`manifest.json`) 색상을 `#0F141C`로 통일했습니다.
- 통화 화면을 고정 뷰포트(`h-screen`, dvh 지원 시 `h-dvh`) 내부 스크롤·safe-area 여백으로 고정하고 제어 버튼 라벨을 「답변 끝」으로 통일했습니다(P0-1~P0-6 묶음 반영).

## v2.9.0에서 바뀐 것 (2026-11-10 KST, 전체 코드 리뷰 2차)
- 통화를 끊으면 그 통화는 "복기 대기"로 남고, 복기가 저장돼야 "완료"가 됩니다. 복기 중에 앱을 닫아도 홈 아래 **「끝나지 않은 통화 N개 · 복기하기」** 버튼에서 다시 만들 수 있습니다.
- 복기가 끝나면 바로 아침 강의(그록봇 피드) 후보를 서버로 보냅니다. 복기 화면에서 앱을 닫아도 그날 실수가 다음 날 강의에 들어갑니다.
- 인터넷이 느려도 1분 임시 받아쓰기가 녹음 순서대로 만들어집니다. 기록용 받아쓰기는 실패한 분만 다시 시도하고, 그래도 안 되면 그 분만 임시 받아쓰기로 채웁니다.
- 복기를 「다시 만들기」 해도 이미 끝난 받아쓰기는 다시 하지 않고 이어서 만듭니다. 복기 만들기는 90초 안에 끝나지 않으면 멈추고 다시 만들기를 안내합니다. 연결 오류 뒤 「다시 시도」를 눌러도 같은 통화로 이어져, 튜터가 수업을 처음부터 다시 시작하지 않습니다.
- 「통화 종료」 두 번 누름 방지, 통화 중 연결이 끊겼을 때 「여기서 끝내고 복기 보기」, 화면 꺼짐 방지 다시 걸기.
- 내 말이 전혀 기록되지 않은 통화는 진도를 올리지 않고 AI 복기도 부르지 않습니다.
- 오류 안내: 서버 응답과 화면에는 정해진 한국어 문구와 코드만 나갑니다(내부 오류 원문·계정 정보는 서버 로그/콘솔에만). 키가 없을 때 안내는 「설정 → Gemini 키」로 통일.
- 코치 대화 50개 초과 시 새 메시지가 안 보이던 문제, 복기 AI가 돌려준 실수 id 검사, 빈 녹음 조각을 "저장됨"으로 답하던 서버 문제 수정.
- 자세한 목록과 근거: [`docs/reviews/2026-11-full-code-review.md`](./docs/reviews/2026-11-full-code-review.md)

## 보안·한도
- 오류 응답은 `server/errors.ts`의 `apiError()`만 사용합니다: `{ ok: false, code, error }`에서 `error`는 사용자용 한국어 문장, `code`는 `NO_SERVER_KEY`·`REVIEW_FAILED`·`TRANSCRIBE_FAILED` 등 정해진 값입니다. `err.message`를 응답에 넣으면 `npm test`가 실패합니다.
- 응답 헤더: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. 다른 출처에는 CORS 허용 헤더를 보내지 않습니다(같은 출처 전용).
- 모든 비용 발생 API와 Live 연결은 Firebase 로그인 토큰이 있어야 합니다(`server/auth.ts`). 서버는 자기 Gemini 키만 쓰고, 앱이 보낸 키는 받지 않습니다.
- 1인당 한도: 1분 60회, 하루 1,500회 Gemini 호출, 하루 60번 통화 시작(`server/rateLimit.ts`, 서버 메모리 기준). 통화 시작은 직접 연결(토큰 발급)과 서버 중계 모두 센다(바로 이어진 폴백은 한 번으로). 공개 피드 주소(`/feed/…`)는 같은 IP에서 분당 30회까지이고, 없는 주소는 3분간 기억해 바로 404로 답합니다. 음성 미리듣기·복기 문구 읽기(`/api/gemini/tts`)는 500자까지입니다(2026-11-29).

## 알아 둘 한계
- 아침 강의 음성, 그록봇 피드 설정, 서버 예비 녹음은 서버 안 `.data/` 폴더에 저장됩니다. AI Studio 배포(Cloud Run)에서는 서버가 다시 켜지면 지워질 수 있습니다. 피드 설정과 설정에 저장한 Gemini 키는 Firestore `feeds/{id}`에 암호화 백업되어, 새로 켜진 서버가 그록봇 요청만으로 복원합니다(v2.8.1). 아침 강의 음성은 mp3(48kbps; ffmpeg가 있으면 lame, 없으면 `@breezystack/lamejs`)로 생성·서빙·백업하고 피드 키로 암호화해 Firestore `feeds/{id}/days/{날짜}/audio/{n}` 청크 문서(청크 한도 8 유지, `firestore.rules` 변경 없음)에 함께 백업하며, 새로 켜진 서버가 TTS를 다시 돌리지 않고 내려받아 복원합니다(2026-11-25, Firebase 콘솔에서 `firestore.rules` 게시 필요). 오디오 재생성이 실패하면 원인 분류(`audioError`), 다음 재시도 시각(`audioRetryAfter`), 백업 업로드 결과(`audioBackup`)가 진단 `diag.json`에 남습니다. 대본을 쓴 뒤 실패한 생성(예: TTS 시간 초과)도 대본을 백업해, 재배포 뒤 새 서버가 새로 만들지 않고 같은 대본으로 음성만 다시 만듭니다(2026-11-27). 예비 녹음은 여전히 지워질 수 있습니다. `.data/`는 배포 이미지에 넣지 않습니다(`.dockerignore`·`.gcloudignore`). 개발 작업공간의 옛 데이터가 게시본에 섞이지 않게 하기 위해서입니다. 로컬 `feed.json`이 이미 있어도 서버는 5분에 한 번 Firestore 백업을 다시 확인합니다. 백업의 sync가 더 새로우면 그 상태와 키로 바꿉니다(2026-11-25).
- 허용 계정 이메일이 `firestore.rules`, `server/auth.ts`, `src/services/firebase/auth.ts`에 고정돼 있습니다(베타 전에 바꿔야 함).
- `npm audit`에 10건(high 8, moderate 2, 2026-11-10 기준)이 나옵니다. Firebase가 쓰는 `@grpc/grpc-js`(서버용 통신 라이브러리), 개발 서버용 `vite`·`esbuild`, `qs`·`re2js`·`source-map-js` 등입니다. `npm audit fix`는 Firebase SDK 버전을 올리므로 실기기 QC 뒤에 따로 적용하는 것을 권장합니다.
- 설정 → 사용량의 "예상 비용"은 `src/config/models.ts`의 단가표로 계산합니다. 2026-11-26 이후 통화는 Gemini Live가 보내 준 실측 토큰(`usageMetadata`)으로, 그 전 통화와 끊긴 통화 복구분은 추정식으로 계산합니다. 최종 청구액은 Google Cloud 콘솔이 기준입니다.

## 실행

```bash
npm install
npm run dev        # 개발 서버 (포트 3000)
npm run lint       # 앱 타입 검사
npx tsc -p tsconfig.server.json --noEmit   # 서버 타입 검사
npm run build      # 배포용 빌드
npm test           # 자동 테스트 (tests/*.test.ts, 25개)
npm start          # NODE_ENV=production 에서 dist/ 를 서빙 (NODE_ENV가 없어도 Vite가 없으면 dist/ 서빙)
```

서버에는 `GEMINI_API_KEY`가 있어야 합니다(AI Studio: Settings → Secrets). 상태 확인: `/api/gemini/status`(키 값과 파일 경로는 보여 주지 않고, 찾았는지와 찾은 곳의 종류 `env`·`file`·`proc`·`firestore:user-settings` 등만 표시).

**배포 서버에 키가 안 들어갈 때**(2026-10 현재 AI Studio Publish가 Secrets를 서버에 전달하지 않는 문제): 앱의 설정 → **Gemini 키** 탭에서 키를 저장하면 됩니다. 키는 내 계정 Firestore(`users/{uid}/private/gemini`)에만 저장되고, 서버는 로그인 토큰으로 읽어 메모리에만 둡니다(`server/userKey.ts`). 배포 환경에 진짜 키가 생기면 그 키가 우선이고, 이때 `keySource`가 `firestore:user-settings`가 아닌 값으로 바뀝니다.

## AI Studio ↔ GitHub 작업 규칙
- GitHub에서 PR을 병합했다면, **AI Studio에서 먼저 GitHub 변경을 가져오기(pull)** 한 뒤에 AI Studio에서 작업하세요. 가져오지 않고 올리면(push) AI Studio의 옛 파일이 GitHub의 새 파일을 덮어씁니다(2026-10-14에 `package-lock.json`이 이렇게 되돌아가 CI가 실패했음).
- `package.json`을 바꾸면 `package-lock.json`도 함께 다시 만들어 올려야 CI(`npm ci`)가 통과합니다.
- 모든 push와 PR에서 GitHub Actions CI가 설치 → 타입 검사(앱·서버·테스트) → 빌드 → 자동 테스트(`npm test`)를 확인합니다(`.github/workflows/ci.yml`).
