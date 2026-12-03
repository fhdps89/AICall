# 원콜 V2 프로젝트 맥락

정본 문서는 아래 두 개다. 이 파일은 현재 상태 요약이며, 어긋나면 설계서 v1.8과 업무지시서 v2.0을 따른다. 변경 이력은 `docs/history/changelog.md`, 구조는 `docs/ARCHITECTURE.md`, 결정 이유는 `docs/adr/`에 있다.
- `docs/design/원콜_제로베이스_설계서_v1.8.md`: 설계서(v1.6 찬식님 승인, v1.7 Claude CLI 검토, v1.8 찬식님 결정 TG 4512 11건 반영).
- 업무지시서 v2.0(`docs/design/원콜V2_업무지시서_v2.0_Part1_§0-§3.md`, `..._Part2_§4_S0-1-S3-3.md`, `..._Part3_§4_S4-1-S7_§5-§6.md`): 코딩 모델용 최종 정본(`docs/design/원콜V2_업무지시서_v1.1.md`는 구버전 참고용).

## 현재 상태
- **S1-3 인증·온보딩**(2026-12-03 KST, Draft PR, 브랜치 `el/s1-3-auth-onboarding`, 선행 S1-1·S1-2 머지됨): Google 로그인 1종, 세션 쿠키 `__Host-onecall_session`(14일 `HttpOnly·Secure·SameSite=Lax`)·CSRF 이중 제출 쿠키 `__Host-csrf_token`·모든 쓰기 `/api` 요청의 Origin 허용 목록(`Origin` 없음·`null` 거부)·로그인 시 `auth_time` 5분 검사, 초대 명단(`beta_invites`, 이메일 소문자 비교), 가입(`POST /api/account`: 계정 + Progress 2 + Plan 2, 쓰기 5건, `real` 상한 11, 12번째는 `403 ACCOUNT_LIMIT`), 녹음 동의·철회(철회 시각 필드 없음)·목록 전환, `GET /api/home`(쓰기 0)·`POST /api/home/seen`(하루 첫 호출만 쓰기 1), 내부 API `POST /internal/test-accounts`(`kind=test`, 쓰기 5)·`/internal/beta-invites`(`X-Internal-Secret`, 실패는 404), 클라이언트 `Login·Onboarding·Home·Settings`, `ADR-005`(동시 가입 시 상한 11 보호는 `[미확인]`, `TODO(S1-3 emu)`). 인증은 `AuthAdapter`(Firebase Admin 구현 + 결정론적 모의)로 분리했다. `createApp`은 `deps`를 줄 때만 인증·계정 라우트를 올리고(health 테스트는 `{version}`만), 운영 의존성은 `startServer` 때 만든다(Firebase 초기화는 첫 사용 때). 새 서버는 `npm run serve:v2`(8081)로만 돌고 게시 진입점(루트 `server.ts`, `npm start`/`dev` = `tsx server.ts`)과 루트 `index.html`은 그대로다. 동의 문구·`CONSENT_VERSION` 정본은 `shared/consent.ts`(클라이언트도 씀)이고 `server/config/consent.ts`가 다시 내보낸다. 로컬 시험·환경 변수 이름은 README 「S1-3 로그인·가입 로컬 시험」.
- S1-1 골격·CI(2026-12-03 KST, 브랜치 `el/s1-1-skeleton`, PR #99로 머지됨): `server/index.ts`(기동 검사 fail-closed·`version.txt`·부팅 로그 버전, 기본 포트 8081, `npm run serve:v2`), `server/app.ts`, `GET /api/health`(`version.txt` 값, 없으면 `unknown`), `server/logger.ts`(7개 고정 필드·금지 키 제거·uid 해시 8자), `server/lib/kstDate.ts`(`kstDate`·`kstAt`), `client/` Vite+React 빈 앱, `server/smoke.ts`(`npm run smoke`), `.github/workflows/ci.yml`(PR 검증, main push 때 `version.txt` 자동 커밋은 S1 묶음 머지 뒤 확인), `tests/server/architecture.test.ts`(§1.4 정적 가드 7종). 게시 진입점(루트 `server.ts`, `npm start`/`dev` = `tsx server.ts`)과 루트 `index.html`은 바꾸지 않았고 새 서버는 스파이크와 연결하지 않았다. `npm run build`는 서버 `tsc`만, 클라이언트는 `npm run build:client`. 가드 6(전체 저장소 금지어)은 `tests/`·`docs/`·`*.md`를 검사에서 뺐다(설계 문서가 금지어를 금지 문구로 적음). 머지·재게시는 찬식님 지시(t771u)에 따라 검증 뒤 진행한다.
- S1-2 데이터 계층(2026-12-03 KST, 브랜치 `el/s1-2-data-layer`, PR #100으로 머지됨): `shared/types/`(§3.1·§3.4), `server/lib/schema/`(엔티티별 Zod strict), `server/lib/firestore.ts`(`Db`·`OwnedPatch`·`RequestMeter`·`MeteredDb`: 요청별 `fs_reads`·`fs_writes` 로그, GET 쓰기 시 `WriteOnGetError`), `inMemoryDb.ts`, `ulid.ts`, `keys.ts`, `server/internal/opsAlerts.ts`(`raiseOpsAlert`, 생성 전용·이메일 제거), `server/domain/{lessonPace,planValidation,curricula,stateMachines}.ts`, `server/modules/{plan/defaults,review/progressDefaults}.ts`, `curricula/{us_travel,opic}.json`, `firestore.indexes.json`, `firebase.json`(에뮬레이터 8085), `tests/helpers/createTestEnv.ts`, 규칙 테스트 `npm run test:rules`(에뮬레이터·Java 필요, `npm test`에서는 제외). `firestore.rules`는 전면 거부 그대로이며 `aicall-v2`에 게시하지 않았다. 게시 진입점(루트 `server.ts`, `index.html`)은 바꾸지 않았다.
- Live 엔진 모델(2026-12-03 12:11 KST, 찬식님 t752u): Gemini 4 Live와 3.8 Live를 비교하지 않고, Live 통화 엔진이 쓰는 모델 ID를 `gemini-3.8-live`에서 `gemini-4-live`로 바꾼다. STT(`gemini-3.5-transcribe`)와 TTS(`gemini-3.8-flash-tts`), 텍스트(`gemini-3.8-flash`)는 그대로다. Live Translate는 쓰지 않는다. 설계서 v1.8·업무지시서의 `gemini-3.8-live` 문구는 당시 설계 기록이라 이번 변경에서 고치지 않는다. 머지·다시 게시는 찬식님 승인 후에만 한다.
- 저장소 운반(2026-12-03 09:00 KST, t738s3659): AIS가 다른 GitHub 저장소로 재연결되지 않아, `fhdps89/AICall` `main`에 `AICall-V2` `03cfbf8` 트리를 일반 커밋으로 올렸다. 구 앱 백업은 `backup/v2.10.0-pre-v2-20261203`와 태그 `v2.10.0-final`(`b167296`). 롤백은 그 내용을 다시 머지한 뒤 AIS Pull+Republish. AIS 앱이 필요로 하는 `metadata.json`(이름·`MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`)만 구 트리에서 유지했다. 구 Firebase 프로젝트에 묶인 `firebase-applet-config.json`은 넣지 않았다(V2는 `aicall-v2`와 AIS Secrets).
- AIS Republish 대화상자(2026-12-03, t742s3689): V2 트리 Pull 뒤 「This app uses a legacy Gemini API configuration」이 뜬다. `metadata.json`은 구 v2.10.0(대화상자 없이 게시됨)과 같다. 1순위 원인: V2는 `new GoogleGenAI({ apiKey })`만 쓰고 `process.env.API_KEY`/`process.env.GEMINI_API_KEY` 리터럴이 없으며, 키 이름도 `ONCALL_V2_GEMINI_API_KEY`·`GEMINI_API_KEY`뿐이다. 구 `server.ts` `GEMINI_KEY_NAMES`는 `GEMINI_API_KEY`, `API_KEY` 등 AIS 관례 이름을 같은 파일에 두었다. 공식 문서(https://aistudio.google.com/docs/aistudio-build-mode)는 서버 측 `GEMINI_API_KEY`와, 2026-05-14 이전 앱은 Gemini 기능을 고칠 때 에이전트가 코드를 권장 서버 측 방식으로 올린다고 한다. 수정: `ONCALL_V2_GEMINI_API_KEY` 우선은 유지하고, 뒤에 `GEMINI_API_KEY`·`API_KEY`·`GOOGLE_API_KEY`·`GOOGLE_GENAI_API_KEY`를 읽으며, 생성자 옆에 `process.env.GEMINI_API_KEY`·`process.env.API_KEY` 리터럴을 둔다. 「Update app」은 코드를 자동 수정하므로 누르지 않는다. 2순위 후보: `@google/genai`가 구 트리 `2.24.0`이 아니라 `1.52.0`인 점(이번 최소 수정에는 포함하지 않음).
- AIS Republish 대화상자 2차(2026-12-03 09:53 KST, t742s3689): PR #93(`65599da`)으로도 「legacy Gemini API configuration」이 남았다. 구 v2.10.0(`b167296`)과 전수 비교(`metadata.json` 동일, 둘 다 importmap·vite define 없음)한 뒤 순위: ① `@google/genai` lock 구 `2.24.0` vs V2 `1.52.0`(출처 있는 근거는 없고 구 트리와의 유일한 Gemini 쪽 의존성 차이라 먼저 맞춤. `interactions`·`live.connect`는 1.x에도 있어 근거로 쓰지 않음), ② 구 트리 `.aistudio/artifacts/brain/1bc322d0-…/`(AIS 앱 URL의 id와 같은 id의 산출물 2파일) 소실, ③ `spikes/s0-1/client-sdk-write.ts`가 `process.env.FIREBASE_PROJECT_ID` 등을 읽어 AIS 채팅이 변수를 요구한 것으로 추정(`FIREBASE_PROJECT_ID`는 V2에서 필요 없음: 서버는 `FIREBASE_SERVICE_ACCOUNT_JSON`만 읽고 기동 검사도 그것과 `ONCALL_V2_INTERNAL_SECRET`뿐), ④ `engines`·`start`(`node`→`tsx`)·express 4/5·vite 부재는 영향 낮음으로 판정. 수정: `@google/genai` `^2.24.0`(lock `2.24.0`), `.aistudio/` 해시 일치 복원, `client-sdk-write.ts`는 설정 파일 경로 인자. `firebase-applet-config.json`(구 Firebase 프로젝트)은 복원하지 않는다. 확신도 중간, 머지 뒤 Pull+Republish로만 확인된다. 「Update app」은 누르지 않는다.
- AIS 「Update app」 동기화(2026-12-03 10:44 KST, t747s3741): 찬식님이 대화상자에서 「Update app」을 눌렀고, AIS 에이전트가 커밋하지 않은 채로 `metadata.json`에 `majorCapabilities`를 추가하고 `server/lib/genai.ts`(`createServerGoogleGenAI`, `process.env.GEMINI_API_KEY`·`process.env.API_KEY` 리터럴, User-Agent `aistudio-build`)를 만든 뒤 `spikes/s0-1/main.ts`·`spikes/s0-3/golden-run.ts`가 그 헬퍼를 쓰게 했다. GitHub `main` `0f388b4`와 맞추는 Draft PR은 이 구조를 그대로 넣는다. 헬퍼의 환경 변수 폴백은 `GEMINI_API_KEY`·`API_KEY`뿐이나, 호출부는 `resolveGeminiApiKey()` 결과를 인자로 넘겨 `ONCALL_V2_GEMINI_API_KEY` 우선을 유지한다.
- 코딩 주체(2026-12-03 08:23 KST, t738s3640): 원콜 V2 S1~S7 코드는 Engineering Lead(Grok Bot)가 직접 작성한다. agy Hydrogen은 코딩에 쓰지 않는다. 검증 게이트는 그대로다.
- 배포 대상(t735s3634): 기존 AIS 앱 https://aicall.ai.studio/ . 올리면 지금 사용자 앱은 내려간다.
- PR #1(`englead/v2-docs-20261202`)이 2026-12-02 22:48 KST `main`에 머지됨(`f2070c5`).
- 녹음 동의 문구(내 목소리 + AI 목소리 한 트랙)는 2026-12-02 22:47 KST 원안 승인됨.
- S0 묶음(S0-1·S0-2·S0-3) 코드·테스트 최종 수정 완료(찬식님 승인 1회). 묶음 머지는 끝 PR #5 하나로 찬식님이 한다. S0-4(아이폰)는 비차단이라 건너뜀. (상태 갱신: S0 재연결 PR #98까지 `main`에 머지됨.)
- S0 최종 수정 반영:
  - S0-3 골든 실행(`golden-run.ts`): `spikes/golden/<call_id>.turns.json` sidecar(`TranscriptTurn[]`)를 `deps.loadCallTurns`로 읽어 코치(AI)·`system_nudge` 턴을 복기 프롬프트 및 앵무새 판정에 반영(없으면 `not_judgeable`), 통화별 STT 예외 격리(`failedCalls`에 `error_class`만 기록), 진입점 `catch` 종료 코드 1.
  - S0-3 relay(`relay.ts`) 및 Live 매퍼: `MAX_CONSECUTIVE_RECONNECTS = 3` 초과 시 `engine_error` 종료·`ended` 통지(`turn_complete` 시 0 초기화), `gemini-live-map.ts`(`mapGeminiServerMessage`) 순수 함수 분리·단위 테스트.
  - 공용 대기 유틸 및 S0-2: `server/lib/requestTimeout.ts`(`REQUEST_WAIT_DEADLINE_MS = 3000`, `requestWait`)로 정렬 및 `GoogleDriveStore DEFAULT_BUDGET_MS = 3000`, `GET proxy/:fileId` 허용 ID 집합 외 `404`, `stream-test` 0바이트 시 `first_byte_ms: null`.
- 프록시 5분 끊김 대응(2026-12-03 13시대 KST, 미니미 전달 TG 4635, 브랜치 `el/s0-proxy-reconnect`): 게시 서버 실측에서 WS echo와 Live 중계가 각각 시작 후 약 301.6초에 close 1006으로 끊겼다(goAway 0). 배포 설정(요청 제한시간)은 바꾸지 않고 코드로 푼다. 원인 가설은 「연결(요청)당 약 300초 제한」이며 설정 화면 값은 확인하지 않았다.
  - 서버(`relay.ts`): 세션 상태를 소켓에서 분리했다. `init`의 `call_id`가 살아 있는 세션과 같으면 새 소켓을 그 세션에 붙이고(`ready` + `reattached: true`) 새 Gemini 연결을 만들지 않는다. 옛 소켓 close는 세션을 끝내지 않는다. 마지막 소켓이 close code 1000(정상)으로 닫히면 유예 없이 즉시 `ws_closed`로 끝내고, 1006 등 그 밖의 code면 `detachGraceMs`(기본 30초) 동안 세션을 유지하다 그동안 같은 `call_id`로 재접속이 없으면 `ws_closed`로 끝낸다. 다른 열린 소켓이 남아 있으면(겹침 구간 포함) 1000이어도 세션을 끝내지 않고, 최신 소켓이 끊겨도 옛 소켓이 살아 있으면 그쪽으로 송신하며 유예 타이머를 걸지 않는다. 명시적 `end`는 모든 소켓에 `ended`를 보내고 닫는다. 리포트에 소켓 필드 3종과 이벤트 `client_socket_attached`·`client_socket_classified`·`client_socket_detached`(`meta.close_code`)를 추가했다. 분류는 소켓이 현재 소켓이 되는 시점(promote)에 클라이언트가 정한다(처음 승격=`initial`, 시도 시작 뒤 승격 전까지 현재 소켓을 잃었으면 `reconnect`, 아니면 `rollover`). `init`은 `ready` 전에 가야 해서 분류를 담지 못하므로, 승격 직후 클라이언트가 `{type:'attach_class', attach_reason}`를 현재 소켓으로 보내고 서버가 이를 받아 `client_socket_rollovers`·`client_socket_reconnects`를 올린다(`initial`·알 수 없는 값은 올리지 않음, 소켓당 한 번). `client_socket_attaches`는 attach 시점에 센 새 소켓 전체 합계다. `go_away_count`·`resumes`(Gemini 재개)와 섞지 않는다. 클라이언트 종료 로그의 `client_socket_rollovers`·`client_socket_reconnects`는 같은 기준의 성공한 승격 수라서 같은 통화의 서버 리포트 값과 같아야 하고, 실패한 시도는 `attach_attempts_failed`로 따로 센다. 끝난 `call_id`(최근 200개)로 `init`이 오면 새 세션을 만들지 않고 `ended`를 보낸 뒤 1000으로 닫는다.
  - 클라이언트(`rolling-socket.ts`, `stream-client.ts`, `ws-hold-client.ts`): 소켓이 준비(`ready`/`connected`)를 받아 현재 소켓이 된 뒤 `SPIKE_ROLLOVER_SEC`(기본 240초)가 지나면 새 소켓을 먼저 열고 준비된 뒤 전송을 옮기고 옛 소켓을 1000으로 닫는다. 그 전에 1006 등으로 끊기면 같은 `call_id`로 재연결한다(250ms부터 2배씩, 최대 5초 백오프, 총 25초 예산). 종료 로그에 승격 시점 기준 롤오버 수·재연결 수(`client_socket_rollovers`·`client_socket_reconnects`)·실패한 시도 수(`attach_attempts_failed`)·누락 프레임 수를 남긴다.
  - 측정 도구: `spikes/s0-3/cut-proxy.ts`(연결마다 N초 뒤 끊는 TCP 프록시), `spikes/s0-3/measure-local-server.ts`(ws-echo+Live 중계만 올리는 로컬 서버).
  - 게시 사이트에는 이 수정이 없다. 머지·재게시는 찬식님 명시 승인 뒤에만 한다. (상태 갱신: 코드는 PR #98로 `main`에 머지됐다. 게시 사이트 반영 여부는 이 파일에서 확인하지 못했다.)
- 실측(S0-1 6~10, S0-2 6~11, S0-3 4~6)은 S0 묶음 머지·AIS 새 앱 게시·Secrets 입력 뒤 EL이 한다. 골든셋 CSV는 찬식님이 직접 승인한다.

## 범위 및 인프라
- 현행 5만 3천 줄(`fhdps89/AICall`)을 버리고 핵심 루프(실수 → 다음 날 6분 강의 → 다시 말해 보기)와 LLM 강의 코치만 `fhdps89/AICall-V2`에 새로 짓는다.
- Firebase `aicall-v2`(Spark, Auth + `(default)` Firestore만, Storage 버킷 미사용, `firestore.rules` 전면 거부).
- 오디오는 44.1kHz 모노 192k mp3 전용이며 운영자 구글 드라이브 전용 폴더(`원콜V2/`)에 14일 보관한다(공개 링크 금지, 서버 프록시 Range 재생).
- 서버 내부 타이머 금지. 요청 내 짧은 백오프 대기는 `server/lib/requestTimeout.ts`(3초 마감)만 경유하며, 지연 작업은 박스 폴러가 부르는 `/internal/jobs/*` POST가 처리한다.

## 핵심 규칙 및 결정
- 정상 통화: 3분 이상이고 `user_hangup` 또는 `limit_reached`로 종료된 통화(사용자 네트워크 끊김 보상 없음).
- 하루 상한: 통화 10분, 강의 생성 2회, TTS 성공분 1,200초 + 실패 합성 600초 분리 집계, real 전체 일 원가 $25 초과 시 경보만 발송.
- 강의: 04:00 생성, 07:00 웹 푸시(미발송 07:15 텔레그램 경보, 지연 분 12:00까지 발송).
- 코치: 제안 → 사용자 승인 → 서버 적용. 활성 목록당 `add_topic` 최대 3개.
- 찬식님 확인 대기 항목은 설계서 v1.8 쪽으로 진행(2026-12-03 EL 선택, 찬식님 지시): §3.6 #21 SHA-256 필수·대체 검증 없음(S0-2 적용), 고아 파일 경보 기록, upload_failed 없음, #1 #2 #14 #25 설계서 쪽, CONSENT_VERSION='2026-12-02'.
- 앵무새 차단: 직전 AI 3턴 + `system_nudge` 전체 대상 Containment `>= 0.8` 차단(`server/domain/parrot.ts`, S3-2 재사용).
- 인증: uid는 세션에서만, 상태를 바꾸는 요청은 CSRF 헤더 필수, `kind=test`는 `real` 상한 11에 안 들어간다(ADR-005).

## 막힌 것·확인 대기
- **`CONSENT_VERSION`**: `2026-12-02`. 2026-12-02 23:54 KST 찬식님 「계속 진행」 뒤 2026-12-03 01:11 KST에 정한 값이다. S1-3 초안이 자리 표시 값 `PENDING-CONFIRMATION-consent-v1`로 바꿨던 것을 이 값으로 되돌렸다. 동의 문구 원문은 승인본(2026-12-02 22:47 KST)과 같다.
- **찬식님·EL 조치(이 PR에서 하지 않음)**: Firebase `aicall-v2` Authentication에서 Google 로그인 사용 설정, 초대할 이메일을 내부 API(`/internal/beta-invites`)로 등록, 테스트용 Google 계정 이메일 지정(업무지시서 §3.6 #18), `ONCALL_V2_ALLOWED_ORIGINS` 값 정하기(기본 `https://aicall.ai.studio`), 클라이언트 `VITE_FIREBASE_*` 4개 값 주입, 실제 화면의 동의 문구가 승인본과 같은지 확인.
- AIS 앱 서버 진입점: 루트 `server.ts` + `npm start`(`tsx server.ts`)를 넣었다. 게시 컨테이너에서 실제로 이 스크립트를 쓰는지는 S0-1 실측으로 확인한다.
- 드라이브 `sha256Checksum` 제공 여부·`about.get` 권한·OAuth 동의 화면 게시 상태 `[미확인]` (S0-2 실측 필요).
- Live 첫 턴 `promptTokenCount` 수신 및 세션 중 텍스트 턴 주입 동작 `[미확인]` (S0-3 실측 필요).
- 과 데이터 공백(S1-2): 원본(`defaultGoals.ts`)에 제목만 있어 `curricula/us_travel.json`(13개)·`opic.json`(14개)의 `goal_en`은 빈 문자열, `key_phrases_en`은 빈 배열이다(내용을 지어내지 않음, `incompleteLessonIndexes`가 전부 미완성으로 보고). `opic.json`은 초안, 찬식님 확인 전이다. 채우기 전에는 S2 이후 통화·강의 지시서에 쓰지 않는다.
- 찬식님 브라우저 작업 대기:
  - Firebase `aicall-v2`와 새 AI Studio 앱 생성 및 Secrets 입력
  - 드라이브 OAuth 클라이언트 발급
  - V2 전용 Gemini 키 확보
- 홈 응답 중 `lecture_today`(S4-3)와 `usage_remaining_sec`(S2-2, 최종 caps는 S5-3)는 해당 단계 전까지 `null`이다.

## 작업 규칙
- 한 번에 한 단계씩 Draft PR(`base: main`, `assignee: fhdps89`), 커밋 작성자 `fhdps89 <episode.kim@gmail.com>`, `Co-authored-by` 금지.
- S0 묶음(`S0-1`~`S0-3`) 끝에 찬식님만 머지·Republish한다. `main` 직접 push, force-push, rebase, reset 금지.
- 매 PR은 `npm run typecheck && npm test`와 정적 가드·소유권 테스트를 통과해야 한다(S1-3 추가).
