# 원콜 V2 아키텍처 (S5-3 반영)

정본은 `docs/design/원콜V2_업무지시서_v2.0_Part1_§0-§3.md`(§1.4 금지 규칙·정적 가드, §2.2 디렉터리, §2.3 소유권)와 설계서 v1.8(§5 단일 쓰기 경로)이다. 이 문서는 S1-1 시점에 저장소에 실제로 있는 것과 앞으로 지킬 원칙을 요약한다. 충돌하면 정본이 이긴다.

## 1. 디렉터리

S1-1에서 만든 것은 굵게 표시했다. 나머지는 이후 단계에서 채운다(미리 만들지 않는다).

```text
/
├── server.ts                  # AIS 게시 진입점(`npm start`). S1-1에서 바꾸지 않는다
├── server/
│   ├── index.ts               # 새 서버 기동(`npm run serve:v2`, 기본 포트 8081): version 읽기 → 비밀 fail-closed 검사(실패 로그에도 version 포함) → listen → 부팅 로그
│   ├── app.ts                 # Express 앱 조립(health + `deps`가 있으면 인증·계정·홈·내부 라우트, §7)
│   ├── logger.ts              # 한 줄 JSON 로거. 서버에서 유일하게 stdout에 쓰는 지점
│   ├── smoke.ts               # 빌드된 server/ 전체 import + 가짜 env 기동 + /api/health 확인
│   ├── version.ts             # version.txt 읽기(없거나 비면 "unknown")
│   ├── api/health.ts          # GET /api/health (API-37)
│   ├── config/env.ts          # 필수 비밀 이름 검사(fail-closed)
│   ├── lib/kstDate.ts         # kstDate / kstAt
│   ├── lib/requestTimeout.ts  # 요청 안 짧은 대기(3초 마감)의 유일한 통로
│   ├── adapters/clock.ts      # Clock 인터페이스, SystemClock, FixedClock
│   ├── adapters/mock/fixedClock.ts  # 테스트용 FixedClock 재노출
│   ├── domain/                # 순수 함수(Firestore·네트워크·실시계 금지)
│   └── (modules/ internal/ …) # 이후 단계
├── client/                    # Vite + React 빈 앱(`npm run build:client`, 결과는 dist/client). tsconfig.json은 src, tsconfig.node.json은 vite.config.ts를 typecheck
├── spikes/                    # S0 측정 스크립트. 본 서버에 붙이지 않는다
├── ops/                       # (S4-2) 박스 폴러·독립 감시(Python, 한 번 실행 = 한 틱, §15). 루틴 등록은 저장소 밖
├── tests/                     # vitest. server/architecture.test.ts가 정적 가드 7종
├── docs/                      # ARCHITECTURE.md, adr/, design/, history/
├── version.txt                # CI가 main 머지 직후 머지 커밋 해시 7자리를 [skip ci]로 기록
└── .github/workflows/ci.yml   # PR 검증 + version.txt 자동 커밋
```

루트 `index.html`과 `server.ts`는 AIS 게시 진입점이라 S1-1에서 건드리지 않는다. 새 서버(`server/index.ts`)는 아직 게시 진입점이 아니며, 기본 포트도 겹치지 않게 8081이다.

## 2. 단일 쓰기 소유 모듈 6개

한 엔티티·필드는 한 모듈만 쓴다. 다른 모듈의 필드는 그 모듈이 export한 `write*(txCtx, ...)` 함수로만 쓴다(`OwnedPatch<T, K>`로 타입 수준 강제, S1-2).

| 모듈 | 소유하는 것 |
| :--- | :--- |
| `AccountModule` (`modules/account`) | Account, BetaInvite, PushSubscription |
| `CallModule` (`modules/call`) | CallSession 통화 중 필드, WS 프록시, InstructionBuilder, prepare 지시서 캐시(S5-2, 메모리) |
| `ReviewModule` (`modules/review`) | 복기, Transcript, Progress, AskedPhrase, Mistake 편집 |
| `LectureModule` (`modules/lecture`) | LectureJob, DailyLecture(`drive_*` 제외), `last_internal_run_at` |
| `PlanModule` (`modules/plan`) | Plan, PlanChange, CoachMemory, CoachMessage, 코치 채팅 |
| `MediaModule` (`modules/media`) | CallRecording, DailyLecture(`drive_*`/`playable`/`expires_at`), MediaAudit, DriveState |

`caps`, `cost`, `metrics`는 소유 모듈이 아니다. 판정·집계·읽기 전용이고, 쓰기는 소유 모듈 함수에 위임한다. 경보 문서(`OpsAlert`)와 유지보수 모드는 모듈 밖 공용 운영 헬퍼가 맡는다. 모든 모듈은 S1-2 이후 단계에서 생긴다.

## 3. 원칙

- **단일 쓰기 경로**: 클라이언트는 Firestore를 직접 읽거나 쓰지 않는다(보안 규칙은 전면 거부). 서버만 Admin SDK로 접근하고, 필드는 위 소유 모듈만 쓴다. 다중 모듈 트랜잭션은 모든 읽기를 끝낸 뒤에만 `write*()`를 호출한다.
- **GET 무부작용**: `GET`은 Firestore 쓰기, 드라이브 쓰기, 잡 시작을 하지 않는다. `GET /api/health`가 첫 사례이고 읽기 전용이다. 기록이 필요하면 `POST`로 분리한다.
- **내부 잡 원칙**: 서버 안에 타이머로 지연 작업을 두지 않는다. 재시도·복기·업로드·삭제·발송은 박스 폴러가 부르는 `POST /internal/jobs/*` 요청 안에서만 하고, 요청 안 대기는 요청이 끝나기 전에 끝나야 한다. `/internal/*`는 `X-Internal-Secret`으로 보호한다(이후 단계).
- **결정론**: 시간·ID·외부 호출은 주입(`Clock` 등)으로 받는다. 도메인·모듈·내부 잡은 실시계를 직접 읽지 않는다.
- **비밀·로그**: 비밀 값은 저장소·로그·테스트에 두지 않는다(테스트는 `FAKE_` 접두 문자열). 필수 비밀이 없으면 기동을 거부한다.

## 4. S1-1 구성요소

- **version**: `version.txt`는 CI가 `main` push에서 `verify` 통과 뒤 방금 머지된 커밋(머지 커밋)의 해시 7자리로 갱신한다(version 커밋의 부모가 그 커밋). `main`이 브랜치 보호 상태면 이 push에 우회 권한이 필요하며 S1 묶음 머지 뒤에 확인한다. `server/version.ts`는 실행 파일에서 위로 올라가 처음 만나는 `package.json` 폴더(저장소 루트)의 `version.txt`를 읽어서, `tsx`로 `server/`에서 돌 때와 빌드된 `dist/server/`에서 돌 때가 같은 파일을 본다. 없거나 비어 있으면 `"unknown"`이고 기동은 한다.
- **health**: `GET /api/health` → `200 {ok: true, status: "ok", version}`. `status`는 업무지시서 API-37 표기, `ok`는 단순 확인용이다. 상태를 바꾸지 않는다.
- **logger**: `log(fields, options?)`. 모든 줄은 한 줄 JSON이고 고정 필드 7개(`ts`, `call_id` 또는 `job_id`, `account_kind`, `stage`, `status`, `latency_ms`, `cost_usd`)를 가진다(없으면 `null`). 추가 맥락은 `extra`로 넣고, 키는 소문자로 바꾸고 `-`·공백을 `_`로 바꾼 뒤 `transcript`, `text`, `email`, `token`, `cookie`, `secret`, `authorization`, `password`, `api_key`, `apikey`, `private_key`, `credential`, `bearer`, `auth`, `session`, `utterance`, `content`, `body`, `message_text`, `x_goog_api_key`, `x_internal_secret` 중 하나를 포함하거나 `key`와 같으면 재귀적으로 제거한다(`message`는 허용). 정규화한 키가 `uid`로 끝나면(`uid`, `owner_uid`, `userUid`) 값은 sha256 앞 8자만 남긴다. 값은 이메일 모양이면 통째로 `[redacted]`, `Bearer …`·`?token=`/`key=`/`api_key=`/`access_token=`/`secret=` 쿼리·`ya29.`/`AIza`/`eyJ` 토큰 모양은 해당 부분만 `[redacted]`로 바꾸고(`message` 포함 모든 문자열 값에 적용), 500자 초과 문자열은 가린 뒤에 자른다. 던지지 않는다. `console` 출력은 이 파일 한 곳뿐이다.
- **kstDate**: `kstDate(now)`는 KST(UTC+9, 서머타임 없음) 날짜 `YYYY-MM-DD`, `kstAt(date, "HH:mm")`는 그 KST 시각의 UTC 시점. 날짜 경계는 KST 00:00이고 형식이 틀리면 던진다.
- **requestTimeout**: `requestWait(ms)`는 요청 안 짧은 백오프 대기를 3초로 제한한다. 서버에서 `setTimeout`을 쓸 수 있는 유일한 통로다.
- **startServer**: `assertRequiredSecretsOrExit`로 필수 비밀 이름을 검사해 하나라도 없으면 listen하지 않고 `exit(1)`한다. 이어서 version을 읽고, 앱을 만들어 listen하고, `stage: "boot"` 로그를 남긴다. 파일을 import하는 것만으로는 아무것도 실행되지 않는다(직접 실행할 때만 시작).
- **build**: `npm run build`는 서버만(`tsc -p tsconfig.build.json`) 빌드해 AIS 쪽에서 클라이언트 도구 없이 돌아간다. 클라이언트는 `npm run build:client`(Vite)가 따로 빌드하고 CI가 둘 다 돌린다. react, react-dom은 Vite가 번들하므로 devDependencies에 둔다.
- **smoke**: `npm run build && npm run smoke`는 `dist/server/`의 모든 모듈을 import하고, 가짜 env로 포트 0에 기동해 `/api/health`를 확인한 뒤 종료 코드 0으로 끝난다.

## 5. 정적 아키텍처 가드 7종 (`tests/server/architecture.test.ts`)

S1-1부터 매 PR이 통과해야 한다. 각 가드는 합성 위반 문자열로 자기 검증을 한다. 대상 디렉터리가 있는 가드는 스캔한 파일이 0개면 실패한다. 가드 2·3·5의 `server/modules/`, `server/internal/`은 아직 없으므로 테스트가 없다는 사실을 명시적으로 단언하고, 그동안은 합성 자기 검증만 가드를 지킨다. 디렉터리가 생기면 자동으로 스캔한다. 주석 제거는 문자열·템플릿·정규식 리터럴 문맥을 보며, 애매하면 지우지 않는다(오탐 쪽).

1. `server/` 전체(`.ts`·`.js`·`.mjs`·`.cjs`)에서 `console.x` 호출, `console[...]`, `= console` 대입·구조분해는 `server/logger.ts` 외 0건이고, 로거 안에는 정확히 1건.
2. `server/domain/`, `server/modules/`, `server/internal/`에서 인자 없는 `new Date()`와 `Date.now()` 0건(`new Date(ms)`는 허용, 주석은 무시).
3. `server/modules/`, `server/internal/`에서 `setInterval(` 0건, `setTimeout(`은 `server/lib/requestTimeout.ts` 외 0건.
4. `client/`에서 `firebase/firestore` import 0건, `SpeechRecognition`/`webkitSpeechRecognition` 0건.
5. `server/domain/`, `server/modules/`에서 `gemini-` 모델 ID 문자열 리터럴 0건(`server/adapters/models.ts` 단독 소유).
6. 코드·설정에서 컬렉션 그룹 질의(`collectionGroup(`), 드라이브 공개 링크(`anyoneWithLink`), `permissions.create` 0건.
7. `.gitignore`에 `.env*`, `spikes/golden/`, `*.mp3`, `*.pcm`이 있고, `git ls-files`에 `spikes/golden/` 경로 0건.

**가드 6의 검사 범위**: `server/`, `client/`, `shared/`(있으면), `spikes/`, `prompts/`, `.github/`의 모든 파일과 저장소 루트 바로 아래의 모든 파일(`index.html`, `metadata.json`, `eslint.config.js`, `tsconfig*.json`, `package.json`, `firestore.rules`, `server.ts`, vite 설정 등)을 본다. 명시적 예외는 `tests/`, `docs/`, 모든 `*.md`, `spikes/golden/`(골든 음성 자료), `package-lock.json`(생성 파일)이다. 같은 목록이 테스트 파일 머리 주석에도 있다. 설계 문서는 이 단어를 금지 문구로 적고 있고, 테스트는 가드가 위반을 잡는지 증명하려고 금지어를 합성해서 써야 하기 때문이다. 정본의 「전체 저장소 0건」을 코드·설정·프롬프트·워크플로 전부로 해석한 것이다.

## 6. S1-2 데이터 계층

- **타입·스키마**: `shared/types/`가 §3.1·§3.4 타입, `server/lib/schema/`가 엔티티별 Zod `strict()` 검증이다. 쓰기는 `createValidated`·`setValidated`·`updateValidated`(트랜잭션용 `tx*`)만 쓰고, 검증 실패는 쓰기 0건으로 `SchemaValidationError`를 던진다.
- **소유**: `OwnedPatch<T, K>`가 타입 수준, `assertOwnedKeys`가 실행 시점에 남의 필드 쓰기를 막는다. 소유표는 업무지시서 §2.4가 정본이다.
- **계측**: `RequestMeter` + `MeteredDb`가 요청별 `fs_reads`·`fs_writes`를 세고, `GET`/`HEAD`에서 쓰기를 시도하면 내부 DB에 닿기 전에 `WriteOnGetError`로 실패한다. `meterMiddleware`는 응답 뒤 로그 한 줄을 남기고, `createApp({ version, requestMeter })`로 붙일 때만 동작한다(없으면 `/api/health` 그대로).
- **키**: `usage_daily/${uid}_${date}`, `ops_alerts/${date}_${code}`(test는 `${date}_TEST_${code}`, 생성 전용), `push_subs/sha256(endpoint)`, `lecture_jobs/${uid}_${date}`, `lectures/${date}`(날짜는 하이픈 그대로). ULID는 `newUlid(clock)`.
- **인덱스**: `firestore.indexes.json`에 `mistakes(status, origin, created_at)`, `calls(status, started_at)`. 컬렉션 그룹 질의는 쓰지 않는다.
- **규칙**: `firestore.rules`는 전면 거부 그대로(클라이언트 직접 읽기·쓰기 없음). `npm run test:rules`가 에뮬레이터로 검증한다.
- **과 데이터**: `curricula/{us_travel,opic}.json`(`index` 0부터). 원본에 제목만 있어 `goal_en`은 빈 문자열, `key_phrases_en`은 빈 배열이며 내용을 지어내지 않았다. `incompleteLessonIndexes()`가 미완성 과를 알려 준다. `opic.json`은 초안, 찬식님 확인 전이다.
- **상태 머신**: `server/domain/stateMachines.ts`의 SM-1/2/3 전이표와 `assertTransition()`(`409 INVALID_TRANSITION`). 조건이 있는 전이는 호출 쪽이 문맥을 넘겨야 한다.

## 7. 인증·세션·초대 (S1-3)

로그인은 Google 1종이다. 클라이언트는 Firebase Auth SDK(`GoogleAuthProvider`)를 로그인에만 쓰고, Firestore SDK는 쓰지 않는다(정적 가드 4). 서버가 Firebase ID 토큰을 세션 쿠키로 바꾼 뒤에는 클라이언트의 Firebase 로그인 상태를 바로 지운다.

- **흐름**: ① 클라이언트가 팝업으로 Google 로그인 → ID 토큰 ② `POST /api/session {idToken}`(API-01)이 토큰을 검증(`email_verified`가 참이고 `auth_time`이 5분 안이어야 함, 아니면 `401 INVALID_TOKEN`)하고 세션 쿠키 + CSRF 쿠키를 내림, `{account_exists}` 응답 ③ 계정이 없으면 `/onboarding`에서 수업 목록을 고르고 `POST /api/account`(API-02, 초대 명단·`real` 상한 확인, 쓰기 5건) 뒤 선택적으로 `POST /api/account/consent`(API-03) ④ `/`에서 `GET /api/home`(API-07, 쓰기 0)과 `POST /api/home/seen`(API-08, 하루 첫 호출만 쓰기 1).
- **쿠키**: 세션 쿠키 `__Host-onecall_session`은 `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=1209600`(14일, `Domain` 없음). 값은 Firebase Admin `createSessionCookie` 결과다. CSRF 쿠키 `__Host-csrf_token`은 `HttpOnly`가 아니고 나머지 속성은 같으며 값은 `crypto.randomBytes(32)`의 16진수다. 로그인마다 새로 만든다. `__Host-` 접두사는 브라우저가 `Secure`·`Path=/`·`Domain` 없음인 쿠키만 받게 해서, 배포 주소(`ai.studio` 아래 다른 앱이 형제 서브도메인으로 있을 수 있음)의 다른 앱이 같은 이름의 쿠키를 심거나 덮어쓰지 못하게 한다. 이름 상수는 `shared/session.ts`(클라이언트도 CSRF 쿠키를 읽는다). `localhost`의 `http` 시험은 Chrome·Firefox만 받는다(Safari는 `Secure` 쿠키를 거부).
- **최근 로그인 확인**: `POST /api/session`은 ID 토큰의 `auth_time`이 주입된 Clock 기준 5분을 넘었거나 없으면 `401 INVALID_TOKEN`이다(유출된 1시간짜리 ID 토큰으로 14일 세션을 만들지 못하게, Firebase 권장). `AuthAdapter.verifyIdToken`이 `auth_time`(epoch 초)을 돌려준다.
- **세션 검증**: 모든 `/api` 라우트(`/api/health`, `/api/session` 제외)는 `server/api/middleware/`의 `origin`(쓰기 요청만) → `session`(쿠키 검증, 없거나 만료·위조·폐기면 `401 INVALID_TOKEN`) → `csrf` → `disabled`(계정을 한 번 읽고 `status=disabled`면 `403 ACCOUNT_DISABLED`) 순서를 지난다. 폐기 확인은 켜져 있다(`SESSION_CHECK_REVOKED`, `server/config/session.ts`). uid는 세션에서만 얻고 경로·본문·쿼리로 받지 않는다. 정지 계정에는 `POST /api/session`도 세션을 내리지 않고 `403`이다.
- **CSRF(Origin 허용 목록 + 이중 제출)**: 상태를 바꾸는 모든 `/api` 요청(GET·HEAD·OPTIONS 제외, `POST /api/session`과 없는 경로 포함)은 먼저 Origin 허용 목록을 통과해야 한다(세션 검증보다 앞이라 위조 요청이 Firebase 호출까지 못 간다). 그 뒤 인증된 요청은 CSRF 쿠키와 같은 값을 `X-CSRF-Token` 헤더로 보내야 한다(상수 시간 비교). 어느 쪽이든 실패하면 `403 CSRF_FAILED`이고, 같은 이름의 CSRF 쿠키가 둘 이상 실려 오면(형제 도메인의 덮어쓰기 시도) 값이 같아도 거부한다. 계정 읽기 앞에서 막는다. `POST /api/session`은 아직 CSRF 쿠키가 없어 Origin 검사만 받는다.
- **`Origin` 헤더가 없는 쓰기 요청은 거부한다(`403`)**: 브라우저는 다른 사이트에서 보내는 POST에 항상 `Origin`을 붙이고, 같은 출처의 `fetch` POST에도 최신 브라우저는 붙인다. 이 API의 정상 호출자는 브라우저뿐이라(서버 간 호출은 `/internal`) 안전한 쪽으로 거부하고, 업무지시서 항목과 충돌하지 않는다. `Origin: null`(샌드박스 iframe 등)도 목록에 없으므로 거부한다. 서버 간 `/api` 호출이 생기면 이 정책을 다시 정한다.
- **Origin 허용 목록**: 환경 변수 `ONCALL_V2_ALLOWED_ORIGINS`(쉼표 구분, 비밀 아님). 없으면 기본 `https://aicall.ai.studio`(현재 라이브 AI Studio 주소로 `PROJECT_CONTEXT.md`·`README.md`에 기록된 값이며 설계서에 있는 값이 아니다). 로컬 시험 때는 클라이언트 개발 서버 Origin을 넣는다.
- **초대**: `beta_invites/{email_lower}`(AccountModule 소유). 이메일은 앞뒤 공백을 지우고 소문자로 바꿔 비교·저장한다. 등록은 내부 API(`POST /internal/beta-invites`)로만 하고, 같은 이메일의 계정(주로 test 계정)이 이미 있으면 `409 ALREADY_EXISTS`다. 초대가 없으면 `POST /api/account`가 `403 NOT_INVITED`다. 이미 계정이 있으면 초대 여부와 관계없이 `409 ALREADY_EXISTS`(계정 확인이 먼저). `real` 계정이 11개면 12번째는 `403 ACCOUNT_LIMIT`이다(`kind=test`는 세지 않는다, ADR-005).
- **가입 트랜잭션**: 모든 읽기(계정, 초대, `real` 수)를 끝낸 뒤 계정 + Progress 2 + Plan 2를 한 번에 쓴다. Progress·Plan은 소유 모듈의 함수(`modules/review/write.ts`, `modules/plan/write.ts`)로만 쓰고, 계정 모듈이 그 경로를 직접 쓰지 않는다. 과 내용(`goal_en` 등)은 필요 없다. `last_seen_date`는 가입 당일(KST) 값이다.
- **내부 비밀**: `/internal/*`는 `server/internal/router.ts`가 `X-Internal-Secret`을 상수 시간으로 비교한다(`SHA-256` 선해시 + `timingSafeEqual`). 헤더가 없거나 틀리면, 그리고 비밀이 맞아도 없는 경로면 같은 모양의 `404`다(존재 여부 미노출). 비밀 검사가 JSON 본문 파싱보다 앞이라 비밀 없이 깨진 JSON을 보내도 `404`다(`/api`만 앱 수준에서 JSON을 파싱한다). 값은 로그·응답에 쓰지 않는다.
- **동의**: 문구 정본은 `shared/consent.ts`(업무지시서 §1.6 원문, 클라이언트가 server/ 코드를 import하지 않도록 shared에 둠, `server/config/consent.ts`가 같은 이름으로 다시 내보냄, 클라이언트도 이 상수를 그대로 보여 줌, 테스트가 원문과 바이트 단위로 대조). `CONSENT_VERSION`은 `2026-12-02`이고 `CONSENT_VERSION_CONFIRMED=true`다(2026-12-03 01:11 KST에 정한 값). `POST /api/account/consent`는 현재 판만 받는다(다르면 `400`). 철회(API-04)는 `recording_consent_at`·`recording_consent_version`을 `null`로 되돌린다(철회 시각 필드 없음). 통화 API(S2-2)는 `assertConsent`/`requireConsent`로 동의를 확인하며, 동의가 없거나 철회했거나 옛 문구 판이면 `403 CONSENT_REQUIRED`다.
- **test 계정**: `POST /internal/test-accounts {email}`(API-49)이 `kind=test` 계정을 만든다(쓰기 5건, 초대·상한 없음). uid는 `AuthAdapter.getOrCreateUserByEmail`이 정한다(운영은 Firebase 사용자 uid, 테스트는 결정론적 값). 이메일이 초대 명단에 있으면 `409 ALREADY_EXISTS`(초대받은 실제 사용자가 영구히 test 계정이 되는 일을 막음). **test 계정에는 반드시 전용 테스트 구글 계정의 이메일을 쓴다**(실제 사용자 이메일 금지, ADR-005).
- **요청 로그의 `path`**: `req.baseUrl + req.route.path`(예: `/api/home`, `/api/account/curriculum`). 라우트가 매칭되지 않은 요청(미들웨어에서 끊긴 401·403·404 포함)은 마운트 접두사(`/api`, `/internal`)만, 접두사도 없으면 `(unmatched)`다. 이메일 같은 값이 들어갈 수 있는 원본 경로는 절대 남기지 않는다(`logBaseUrl`이 마운트 지점에서 접두사를 기억한다).
- **`POST /api/home/seen`**: 계정을 읽고 `last_seen_date`를 조건부로 갱신하는 일을 한 트랜잭션(읽기 1 + 쓰기 0~1)에 묶는다. 두 탭이 동시에 첫 호출을 해도 쓰기는 1건이다(`InMemoryDb`도 읽은 문서가 바뀌면 트랜잭션을 다시 실행해 이 경쟁을 재현한다. 집계 질의의 충돌 검사는 재현하지 못한다).
- **로그아웃**: 로그아웃·세션 해제 엔드포인트는 없다(업무지시서에 없는 항목). 세션은 14일 만료나 서버 쪽 폐기(`revokeRefreshTokens`, 운영자 작업)로만 끝난다.
- **응답의 계정 요약**: `account`에는 uid와 이메일을 싣지 않는다(`AccountView`).
- **클라이언트 번들**: Firebase Auth SDK는 Login 화면에서만 동적 `import()`로 불러온다(`client/src/lib/firebase.ts`, 설정 점검은 SDK 없는 `firebaseConfig.ts`). Home 첫 로드 번들에는 SDK가 들어가지 않는다. `t_home_ready_ms`는 페이지를 새로 연 경우 페이지 시작부터, 앱 안에서 넘어온 경우 Home 마운트부터 잰다.
- **어댑터**: `server/adapters/auth.ts`(인터페이스), `adapters/auth/firebaseAuth.ts`(Firebase Admin, 처음 쓸 때 초기화), `adapters/mock/mockAuth.ts`(테스트용, 네트워크·난수 없음). 운영 의존성(Firestore·Auth·내부 비밀)은 `startServer` 때 `server/lib/realDeps.ts`가 만들고 Firebase 초기화는 첫 사용 때다. `createApp`은 `deps`를 주면 인증·계정·홈·내부 라우트를 올리고, 없으면 `/api/health`만 있다.


## 8. 미디어 모듈: 드라이브 업로드·검증·만료·감사 (S1-4)

MediaModule(`server/modules/media/`)은 드라이브 파일과 그 메타데이터를 한 곳에서 다룬다. 결정 이유는 `ADR-002`.

- **경로**: `원콜V2/lectures/{uid}/{YYYY-MM-DD}_v{n}.mp3`, `원콜V2/recordings/{uid}/{YYYY-MM-DD}_{call_id}.mp3`(`paths.ts`, 날짜 폴더 없음). `uid`·`call_id`는 `[A-Za-z0-9_-]`만 허용한다. 사용자 폴더 ID는 `system_state/drive.user_folders`에 캐시한다(`folders.ts`, 같은 프로세스 동시 호출은 합치고 프로세스 사이 경합은 트랜잭션 재확인으로 먼저 기록한 값에 모은다).
- **업로드·검증**(`upload.ts`, `verify.ts`): 재개 가능 업로드만, MIME `audio/mpeg`, 설명에 uid·날짜·종류·비트레이트·표본 추출률·바이트 수·SHA-256, 공개 권한 없음. 검증은 어댑터의 `verifyUploaded`(바이트 수 → SHA-256 `required` → Range 16KB가 206 → 휴지통 아님)이고 하나라도 어긋나면 그 자리에서 영구 삭제한다. 결과는 `ok`/`deferred`(속도 제한, `nextRetryAt`)/`failed`다. 메타 쓰기는 소유 모듈 함수(`lectureMediaFields`·`writeLectureMedia`·`writeRecordingMedia`·`writeRecordingDeferral`)가 호출 쪽 트랜잭션 안에서 한다.
- **만료·삭제**(`expire.ts`, `remove.ts`): `expires_at`은 올린 날(KST) D의 D+14일 04:00(`computeExpiresAt`). `media/run`이 지난 파일을 영구 삭제 → `drive_file_id`·`drive_path`·`expires_at` 비우기·`playable=false` → MediaAudit `expire`. 삭제 실패는 메타를 남겨 다음 run이 재시도하고, 그 파일의 MediaAudit delete fail이 3건이면 `DRIVE_DELETE_FAILED`. 이미 없는 파일(404)·휴지통 파일도 같은 호출로 끝난다. 강의 `script_text`는 그대로.
- **만료 대상 찾기**: 강의는 계정마다 `lectures` 컬렉션 범위 질의(`expires_at <= now`, `Db.list`). 녹음은 `system_state/drive.user_folders`의 드라이브 폴더를 훑어 파일 이름 날짜로 후보를 거른 뒤 그 후보의 `recording/main`만 읽는다(컬렉션 그룹 질의 금지, 통화 전체 스캔 없음).
- **쿼터**(`quota.ts`): `about.get`, 한도가 있고 90% 이상이면 `QUOTA_90`(`raiseOpsAlert`가 날짜당 1건으로 막음). 한도 없음·0은 경보 없음.
- **감사**(`audit.ts`): 업로드·검증·삭제·만료·프리플라이트·다운로드 실패마다 `MediaAudit` 1건(오류는 코드만, 메시지 없음). 재생 Range 요청은 쓰지 않는다. 고아 파일은 `ORPHAN_ALERT_CODE = null`이라 로그 + 감사 한 건(`error=orphan_*`)만 남긴다.
- **인증 실패**(`authGuard.ts`, `proxy.ts`): 갱신 토큰이 거부되면 업로드와 재생 프록시(`readPlaybackRange`, 쓰기 0건)가 `MediaError('DRIVE_AUTH_FAILED')`로 막힌다. `media/run`의 쿼터 확인이 성공하면 풀린다. 새 서버 기동은 드라이브 비밀 3개가 없거나 갱신 토큰이 거부되면 거부한다(`server/index.ts`만, 루트 `server.ts`·`REQUIRED_SECRETS_S0_1`은 그대로, `REQUIRED_SECRETS_V2_STARTUP`).
- **`POST /internal/jobs/media/run`**(`server/internal/jobs/mediaRun.ts`, API-43): 비밀 검사 → JSON 파싱 순서는 그대로다(비밀이 틀리면 본문이 깨져도 404). 쿼터 확인 → 만료 대상 수집 → 시간 예산(240초) 안 처리 → (04:00~05:00 run) 고아 파일 기록. 응답 `{remaining, processed}`. 인증이 막혀 있으면 `{0, 0}`.
- **내부 비밀 실패 경보**: `X-Internal-Secret` 실패가 분당 10회(1분 슬라이딩 창, 프로세스 메모리)를 넘으면 `ops_alerts`에 `INTERNAL_AUTH_FAILED`(날짜당 1건). 응답은 항상 같은 404이고 값은 기록하지 않는다(`authFailures.ts`).
- **데이터 계층 추가**: `Db.list(collectionPath, filter?)`(직계 문서, 필드 하나의 `==`/`<=`/`>=`, `MeteredDb`는 문서 수만큼 읽기로 센다).
- **어댑터·하네스**: 운영은 `createGoogleDriveStore`(`requestWait`으로 백오프), 테스트는 `MockDriveStore`(삭제 실패·휴지통·쿼터 주입 보조 메서드 추가)를 `createTestEnv`가 등록한다. 네트워크·실제 드라이브는 쓰지 않는다.

## 9. 어댑터 경계·지시서·수신 검증 (S2-1)

결정 이유는 `ADR-001`.

- **어댑터 경계**: 외부 서비스는 `server/adapters/`의 인터페이스 뒤에 둔다. 도메인·모듈은 인터페이스와 역할만 안다. 모델 이름과 단가표는 `adapters/models.ts`(`MODEL_IDS`, `modelIdForRole`, `PRICING_RATES`)에만 있다(정적 가드 5가 `server/domain`·`server/modules`의 `gemini-` 리터럴을 막는다).
- **LiveEngine**(`adapters/liveEngine.ts`, §3.4): `start(session, instruction)` → `onEvent` → `end(reason)`. 통화 한 건당 엔진 하나. 이벤트는 `audio`·`live_transcript`·`usage`·`turn_complete`·`resumed`·`error`(`engine_error`·`instruction_missing`·`reconnect_exhausted`).
- **정책 코어**(`adapters/live/liveCore.ts`, `LiveEngineCore`): 운영(`live/geminiLive.ts`, `@google/genai` Live)과 모의(`mock/mockLiveEngine.ts`)가 같은 코어를 쓰고 소켓(`LiveTransport`)만 다르다. 정책: 소켓당 `init(setup)` 1회, 지시서는 setup 시스템 지시로만 전달, `goAway`는 턴 경계에서 `resume_handle`로 재개, 재연결 시도 연속 5회 실패 시 `reconnect_exhausted`, 성공하면 카운트 초기화, 재개 중 사용자 오디오 최대 100프레임 보관. 컨텍스트 압축 12,000/6,000. 시험은 실제 Gemini를 호출하지 않는다.
- **Llm**(`adapters/llm.ts`, `llm/gemini.ts`, `mock/mockLlm.ts`): S2-1은 `countTokens({role:'live'})`만 구현한다(나머지는 선언만, `not implemented in S2-1`). `instruction_tokens`는 이 값이다. 오프라인 토큰 추정은 쓰지 않는다.
- **InstructionBuilder**(`modules/call/instructionBuilder.ts`): 입력은 활성 목록의 현재 과(`lessonPace`, 영어 제목과 데이터에 있을 때만 `goal_en`·`key_phrases_en`), 「다시 말해 보기」 목표 최대 3개, 고정 규칙(`prompts/coach_instruction_en.md`)뿐이다. 본문은 맨 앞 English-only 블록으로 시작하고 한국어·장면 선택 문구가 없다. 한국어 제목이거나 영어 제목이 없으면 `InstructionBuildError`로 멈춘다. 해시는 본문 SHA-256이라 같은 입력이면 같다. `validateInstruction`이 세 위반(블록 없음·한글 혼입·장면 선택)을 판정하고 스냅샷 시험이 쓴다. 킥오프 문구는 과 제목으로 만든다.
- **수신 검증**(`domain/instructionReceipt.ts`): 첫 턴·재연결 첫 턴 `usage.promptTokenCount`가 `instruction_tokens`의 0.9배 미만일 때만 실패(정확히 0.9배는 통과). 값이 안 오는 경우(`[미확인]`)는 `RECEIPT_CHECK_MODE`(기본 `pass_when_missing`)가 정한다. 첫 연결 첫 턴 실패는 재시도 없이 `instruction_missing`. 문서가 아직 `connecting`이면 `failed`(상한 차감 없음). S2-2는 엔진 연결이 끝나면 문서를 `live`로 바꾸므로, 그 뒤의 첫 턴 수신 실패는 `live → ended_interrupted(instruction_missing)`이고 통화 초만큼 보상한다. `live → failed`는 최종 사유가 `engine_error`이고 첫 오디오 전일 때만이다. 재연결 첫 턴은 1회 재시도 뒤 실패하면 `instruction_missing`(`ended_interrupted`).
- **Live 원가**(`domain/liveCost.ts`): 턴 스냅샷 누적기와 측정 원가식. 단가는 인자로 받는다. 한 통화의 트래커가 재연결을 넘어 합계를 잇고 실패한 통화도 집계한다.
- **하네스**: `createTestEnv`가 `live`(모의 Live 엔진, `liveFactory()`로 추가 생성)와 `llm`(모의 Llm)을 등록한다. 둘 다 네트워크를 쓰지 않는다.
- **EL 확인**: `spikes/s2-1/instruction-question.ts`(지시서에만 답이 있는 질문 1문항, 결과 한 줄)와 S0-3의 첫 턴 `promptTokenCount` 수신 여부. 이 저장소의 시험은 둘 다 실행하지 않는다.

## 10. 통화 경로: WS 프록시·통화 상태 머신·하루 상한 (S2-2)

- **단일 경로**: 브라우저는 Gemini에 직접 연결하지 않는다. `POST /api/calls`(API-10, 본문 `{}`)가 `created` 통화를 발급하고, `WS /ws/call`(API-11)이 서버 프록시(`modules/call/wsProxy.ts`)로 엔진(`LiveEngine`)을 잇는다. 직접 연결·폴백 경로는 없다. `server/index.ts`가 HTTP 서버에 `attachCallWebSocket`을 붙이고 `createApp`과 같은 `CallService` 인스턴스를 쓴다.
- **WS 업그레이드 검사 순서**: 경로 `/ws/call`(아니면 404) → 쿼리 문자열 없음(있으면 400, 토큰을 URL로 받지 않는다) → `Origin` 허용 목록(없거나 밖이면 403) → 세션 쿠키 검증(없거나 틀리면 401) → 계정 존재·사용 중지 아님·동의(403). 인증은 업그레이드에서 끝나고 프레임에는 토큰이 없다.
- **프레임**: 첫 텍스트 `{type:'init', call_id}` 정확히 1회(키가 더 있으면 4400). 발급되지 않았거나 남의 `call_id`는 같은 `4404`(존재 여부를 알리지 않음), 두 번째 init·이미 시작한 `call_id`·같은 사용자의 다른 통화 진행 중은 `4409`, init 전 바이너리는 `4400`, 남은 상한 부족 `4429`, 엔진 연결 실패 `4503`(`CALL_WS_CLOSE`). init 뒤 바이너리는 `[4B uint32 BE seq + 16kHz 16-bit mono PCM]`만 받고, 서버는 24kHz PCM 바이너리와 `ready`·`resuming`·`resumed`·`remaining_sec`·`turn_complete`·`ended` 텍스트를 보낸다.
- **시작 순서**: 동의·상한·소유를 확인한 뒤에만 엔진에 연결한다(`created → connecting → live`). 유지보수 모드면 API-10이 503. 엔진 연결이 실패하면 `failed`(상한 차감 없음). 엔진이 연결되는 동안 클라이언트가 닫히면 연결이 끝난 뒤 닫힘 코드를 적용해 곧바로 종료 처리한다(`wsProxy`의 `initializing` 상태 + `onClientClose`).
- **시간 판정은 타이머가 아니라 프레임 시각(`Clock`)**: 하트비트(`last_heartbeat_at`)는 마지막 기록에서 60초가 지난 뒤 처음 처리하는 프레임에서만 쓴다. 인출 유도는 경과 `2:00`·`4:30`·`7:00`(`[제안치]`)에 대상 1·2·3을 `system_nudge`로 주입하고, 문구에는 상황·의도만 있고 `natural_phrase`가 없다. 날짜 말머리는 영어 고정문이다. 엔진이 재연결 중이라 주입이 거절되면 남겨 두었다가 재연결 뒤 넣는다.
- **인출 대상**(`retrievalTargets.ts`, 통화 시작 때 1회, `CallSession.retrieval_targets`에만 기록): `due_call`이고 그 강의의 `delivered_at` 또는 `opened_at`이 통화 시작보다 이른 실수만, `unaided_retry` 먼저, 나머지는 `last_tested_at`이 오래된 순(미시험 먼저), 최대 3개. 통화 중 `Mistake.status`는 바꾸지 않는다. 대상이 0개여도 통화는 시작한다.
- **통화 상태 머신(SM-1)과 종료 사유**(`endMapping.ts`, `domain/stateMachines.ts`): `created → connecting → live → ended | ended_interrupted`, `created`·`connecting`에서 `failed`. `live → failed`는 첫 오디오 프레임 전의 치명적 엔진 오류에 한정한다. 종료 사유 → 상태·보상: `user_hangup`·`limit_reached` → `ended`, `network_drop`·`reconnect_exhausted` → `ended_interrupted`(보상 없음), `server_restart`·`engine_error`·`instruction_missing` → `ended_interrupted`(통화 초만큼 `call_sec_refunded`). 허용 밖 전이는 `InvalidTransitionError`(409). `qualified`는 `duration_sec >= 180 && status === 'ended'`(복기는 S3-1).
- **하루 상한**(`dailyLimit.ts`, `[제안치]`): `real` 600초, `test` 1800초. 남은 상한 = 상한 − (`call_sec_used` − `call_sec_refunded`). 시작할 때 60초 미만이면 API-10이 429 `CAP_CALL_SEC`(통화 문서·`call_starts` 기록 없음), init 때 다시 확인한다. 통화 중 남은 60초에 마무리 유도를 한 번 주입하고, 0초에 `limit_reached`로 `ended`. 보상분이 있으면 남은 상한이 늘어난다. 자정을 걸친 통화는 `started_at`의 KST 날짜 `usage_daily`에 기록한다. `call_starts`는 API-10에서, `call_sec_used`(보상 사유면 `call_sec_refunded`도)는 종료 때 쓴다. 시작 횟수 8회 429와 판정 공통은 §18(S5-3).
- **고착 정리**(`POST /internal/jobs/reviews/run`, `internal/jobs/reviewsRun.ts`): 마지막 하트비트에서 2분을 넘긴 `live` → `ended_interrupted(server_restart)`, 60초를 넘게 머문 `created`·`connecting` → `failed`(정확히 2분·60초는 아직 아니다). live 고착 통화의 `duration_sec`은 `started_at`~마지막 하트비트다. live 진입 시각은 문서에 따로 없어서, 통화 중 종료(live 진입 기준)보다 준비 시간만큼 길게 잡힐 수 있다. 보상 사유라 같은 초를 보상분에도 더하므로 남은 상한에는 영향이 없다. 복기는 S3-1에서 이 작업에 더한다.
- **클라이언트 오디오**(`client/src/call/`): `downsample.ts`(선형 보간 16kHz Int16 + 업링크 프레임 인코딩), `echoGate.ts`(AI 발화·음소거 중 마이크 미전송, `turn_complete` 뒤 재생 큐 잔여 + 50ms에 재개방), `jitterScheduler.ts`(적응형 리드 버퍼), `audioCapture.ts`·`audioPlayback.ts`, 화면 `CallScreen.tsx`. 통화 중 WebSpeech는 쓰지 않고 무음 차단 스위치는 자리만 두고 기본 OFF. 구 앱의 `GeminiLiveProvider` 직접 연결 경로는 가져오지 않았다. 끼어들기(`interrupted`) 이벤트는 `ClientWsEvent`에 없어 에코 게이트의 `onInterrupted`는 아직 호출되지 않는다(S2-2 범위 밖).
- **시험**: `tests/server/call/{wsProxy,nudgeSchedule,dailyLimit,retrievalTargets,endMapping,earlyDrop}.test.ts`, `tests/server/internal/reviewsRunStuck.test.ts`, `tests/server/api/calls.test.ts`, `tests/client/call/{downsampler,echoGate,jitterScheduler}.test.ts`. 실제 Gemini를 부르지 않는다. 44.1kHz·48kHz 기기 15분 통화(수용 8)는 EL·찬식님 실통화로 기록한다.

## 11. 통화 종료 처리: 병합·녹음·STT·복기 (S3-1)

- **종료 처리 순서**(`EndProcessor.processEnded`, 통화마다 한 번에 하나만 돈다): ① 처리 시점 확인(`ended`는 바로, `ended_interrupted`는 종료 10분 뒤, 재시도 상태의 다음 시각 전이면 건너뜀) → ② 마감 대기(도착 중인 IndexedDB 조각 마지막 하나를 최대 3초) → ③ 병합(서버 버퍼 + 조각, seq 중복 제거·정렬) → ④ 녹음 만들기·올리기(사용자 16kHz와 AI 24kHz를 44.1kHz 모노 한 트랙으로 섞어 192k CBR mp3, 드라이브 업로드·sha256 검증; 서버 버퍼가 없고 조각만 있으면 `user_only`) → ⑤ VERBATIM STT(합친 사용자 PCM만, 한 번; 결과는 버퍼 폴더 `review.json`에 캐시) → ⑥ 복기 커밋(트랜잭션: 상태가 `ended`·`ended_interrupted`인지 확인 → `reviewed`·`qualified`·`user_turns` 쓰기 + 전사 문서 생성, 멱등) → ⑦ 녹음이 `verified`이고 복기가 커밋됐을 때만 버퍼 삭제. 업로드가 실패해도 ⑤⑥은 진행한다.
- **누가 부르나**: 정상 종료는 API-12(`POST /api/calls/:id/end`, 동기 120초 예산; 넘으면 `{review:'pending'}`으로 답하고 이후는 `reviews/run`). 끊긴 통화는 소켓이 닫히는 즉시 `recordInterrupted`가 녹음만 올리고, 복기는 `reviews/run`이 10분 뒤에 한다(`qualified=false`). 서버 재시작으로 고착된 `live` 통화도 같은 경로다. `reviews/run`은 남은 건수와 처리 건수를 돌려준다.
- **상태 전이는 한 번**: `reviewed` 커밋은 트랜잭션에서 상태를 다시 읽어 이미 `reviewed`이면 아무것도 쓰지 않는다. `/end`와 `reviews/run`이 동시에 와도 STT 호출·전사 문서·전이는 한 번이다(프로세스 안 잠금 + 트랜잭션).
- **자료가 없을 때**: 서버 버퍼도 조각도 없으면 녹음 문서를 만들지 않고 `reviewed(qualified=false)`와 빈 전사(`source=live_fallback`)로 닫는다. STT가 실패하면 Live 전사로 `live_fallback` 전사를 만들고 `STT_FAILED` 경보를 올린다(S3-2부터 이 전사로는 실수 탐지·졸업을 하지 않는다, §12).
- **녹음 재시도**(`modules/media/recording.ts`): 실패하면 `upload_pending`, `upload_attempts`+1, `next_retry_at`=+10분. `media/run`이 이어서 올리고 15회 또는 생성 24시간 뒤에 `upload_failed`+`DRIVE_UPLOAD_FAILED`. `expires_at`은 업로드 성공 시각 + 14일이다. 30MB가 넘으면 문서를 만들지 않는다.
- **복기 커밋 재시도**: 실패할 때마다 버퍼 폴더 `state.json`에 시도 횟수와 다음 시각을 쓰고(+10·+20·+30분), 4번째 실패에 `REVIEW_COMMIT_FAILED` 경보를 올린다. 새 Firestore 필드는 없다.
- **저장 위치**: 서버 버퍼 `/tmp/onecall-pcm/{call_id}/`(`user.pcm`·`ai.pcm`과 인덱스, `live.jsonl`, `meta.json`, `chunks/`, `recording.mp3`·`recording.json`, `state.json`, `review.json`, S3-2부터 `review_llm.json`). `*.mp3`·`*.pcm`·`*.wav`는 `.gitignore`에 있다. 전사 본문은 로그에 쓰지 않는다(로거가 `text` 등 키를 버린다).
- **인코더 가용성**: `server/index.ts`가 기동 때 ffmpeg(libmp3lame)와 lamejs를 확인하고 둘 다 없으면 종료 코드 1로 끝낸다. `FFMPEG_PATH`로 경로를 지정할 수 있다.
- **API**: API-13 청크(`express.raw`, 본문 1MB 이하, 읽기만), API-14 상세(읽기 전용, 남의 통화는 404, 드라이브 ID·해시는 내보내지 않음), API-15 녹음(검증됨·만료 전만, `Range` 지원, `Cache-Control: private, no-store`, 쓰기 0). 모두 세션 uid 경로 아래에서만 읽는다.
- **클라이언트**(`client/src/call/chunkBackup.ts`·`chunkBackupIdb.ts`): 보낸 프레임을 `call_id+seq`로 IndexedDB에 저장 → 통화 뒤 연속 seq를 1MB 이하 묶음으로 API-13에 올림 → API-12 호출 → API-14로 `reviewed`와 녹음 `verified`를 확인한 뒤에만 삭제.
- **시험**: `tests/server/call/{endCall,chunks,callDetail,recordingProxy,audioBuffer}.test.ts`, `tests/server/internal/{reviewsRun,recordingExpiry}.test.ts`, `tests/server/modules/media/recording.test.ts`, `tests/server/lib/{mixTracks,encodeMp3}.test.ts`, `tests/client/call/chunkBackup.test.ts`. mp3 형식 확인은 `ffprobe`가 필요하다.

## 12. 복기·숙달: 판정·실수 상태 머신·원자 커밋 (S3-2)

- **흐름**(`EndProcessor.processLocked`): ⑤ VERBATIM STT(캐시 `review.json`) → ⑤-2 복기 LLM 분석(`modules/review/reviewRunner.ts`의 `analyzeReview`, 캐시 `review_llm.json`) → ⑥ 원자 커밋(`modules/review/commit.ts`). `live_fallback`이거나 사용자 발화가 0턴이면 LLM을 부르지 않는다. `live_fallback`이면 `STT_FAILED`(하루·계정 종류당 1건).
- **복기 LLM**(`reviewLlm.ts`): `prompts/review.md`(S0-3 초안 기반, 맨 앞 HTML 주석은 지우고 보냄) + 입력 JSON(전사 턴, 기존 실수, 「다시 말해 보기」 대상). 출력 `{items, repeated, retrieval_results}` Zod strict, 형식 오류는 1회 재호출, 그래도 틀리면 복기 재시도(+10·+20·+30분). 운영 어댑터는 `GeminiLlm.generateJson`(역할 → `models.ts` 텍스트 모델, 단가 `textInPer1M`·`textOutPer1M`). **골든셋 10건 육안 승인은 V2 실통화 뒤**.
- **동일성**(`identity.ts`): 재발 지목은 알려진 ID + 사용자 VERBATIM 발화 속 증거만. 증거 대조는 낱말 경계 부분 일치(대소문자·문장부호 무시).
- **졸업**(`graduation.ts`, 순수 함수): `qualified` + 1단계 `self_correct` + 증거 + 앵무새 창(증거 직전 AI 3턴 + 모든 `system_nudge`) Containment `< 0.8` + `verbatim_stt`. 대상(`retrieval_targets`)에만 적용.
- **신규 실수·물어본 표현**(`askedPhrases.ts`): 실수 최대 5개(중요도 순), 물어본 표현 최대 5개(ULID). 증거 없음·「다시 말해 보기」 응답 구간의 `blocked`·기존 실수와 같은 원문은 버린다.
- **실수 상태 머신(SM-2)** 전이 주체:

| 전이 | 계기 | 트리거 |
| :--- | :--- | :--- |
| `(없음) → due_lecture` | 복기 신규(최대 5개) | `review_new` |
| `due_call → graduated` | 정상 통화 1단계 스스로 맞힘 + 검증 통과 | `retrieval_stage1_pass` |
| `due_call → due_call`(`unaided_retry=true`) | 정상 통화 2단계 뒤 맞힘(또는 앵무새 차단), 직전 `false` | `retrieval_stage2_hint` |
| `due_call → due_lecture` | 정상 통화 실패, 또는 `unaided_retry=true`에서 다시 2단계·실패 | `retrieval_fail` |
| `graduated → due_lecture` | 정상 통화 재발 | `review_repeat` |
| 상태 유지 + `origin: interrupted → normal_call` | 정상 통화 재발 | `review_promote` |
| `due_lecture`·`due_call`·`graduated → dismissed` | 사용자 제외(API-18) | `user_dismiss` |
| `due_lecture → due_call` | 강의 `ready` 커밋(LectureModule, S4) | `lecture_ready` |

  `recent_events`는 최근 20건만 둔다. 통화 중에는 `Mistake.status`를 바꾸지 않는다(대상 배정은 `retrieval_targets`만).
- **원자 커밋**(`commit.ts`): 트랜잭션 하나에서 읽기(통화 → 대상·재발 실수 → 정상 통화면 `Progress`·`Plan`)를 모두 끝낸 뒤 쓰기(통화 복기 필드·`Transcript`·`Mistake`·`AskedPhrase`·`Progress`). 이미 `reviewed`면 쓰기 0. `Plan`은 PlanModule의 `modules/plan/read.ts`(`txReadPlan`)를 주입받아 읽기만 한다. 원가: `review_cost_usd`=복기 LLM, `cost_usd`=Live+STT+복기.
- **실수 API**(`server/api/mistakes.ts` → `modules/review/mistakeApi.ts`): API-16 `GET /api/mistakes?status=`, API-17 `PATCH /api/mistakes/:id`(`natural_phrase`·`reason_ko`만, 쓰기 1), API-18 `POST /api/mistakes/:id/dismiss`(쓰기 1, 다시 제외 409), API-19 `GET /api/mistakes/export`(`onecall.mistakes.v1`), API-20 `GET /api/asked-phrases`. 경로는 세션 uid 아래라 남의 것은 404. GET은 쓰기 0.
- **클라이언트**: `/mistakes`(`Mistakes.tsx`: 상태별 보기·고치기·제외·내보내기), `/asked-phrases`(`AskedPhrases.tsx`), `/calls/:id`(`CallDetail.tsx`: 정상 통화 여부·받아쓰기·녹음 재생). `api()`가 `PATCH`를 보낸다.
- **시험**: `tests/server/review/{commit,graduation,parrot,askedPhrases,identity}.test.ts`, `tests/server/api/mistakes.test.ts`, 에뮬레이터 `tests/emu/reviewCommit.emu.test.ts`(`npm run test:emu`, 동시 커밋 5회 → 전환·진도·실수 1회). 시험 전사는 합성 문장만 쓰고 골든셋 원문은 쓰지 않는다.

## 13. 지표: 원천 문서 기반 계산 (S3-3)

- **산출 위치**: 지표는 `server/modules/metrics/`에서만 계산한다. 읽기 전용이고 소유 필드가 없다(§2의 `metrics`). 지표용 이벤트 컬렉션이나 집계 문서는 만들지 않고, 요청마다 원천 문서를 읽어 계산한 뒤 버린다.
  - `period.ts`: `?from=&to=`(KST 날짜, 기본 `to`=오늘, `from`=`to`-6일, 최대 92일) 해석과 날짜 계산.
  - `sources.ts`: 원천 문서 읽기. `accounts`(kind == 'real') → 계정마다 `accounts/{uid}/calls`(`started_at` ≥ 읽기 시작)·`accounts/{uid}/mistakes` → `lecture_jobs`·`usage_daily`(`date` ≥ from). 모두 컬렉션 하나 + 필드 하나 조건이고 컬렉션 그룹 질의는 없다. test 계정은 계정 단계에서 빠지고, 통화 문서의 `account_kind`와 `usage_daily.account_kind`도 `real`인지 다시 본다.
  - `compute.ts`: 순수 함수로 행 10개를 만든다. 분모가 0이면 `value: null`.
  - `metrics.ts`: `getMetrics`(읽기 → 계산)와 관리자 판정 `isMetricsAdmin`.
- **API**: API-21 `GET /api/metrics?from=&to=` → `MetricsResponse`(`server/api/metrics.ts`). 세션 뒤에 마운트하고, 세션 이메일이 `ONCALL_V2_METRICS_ADMIN_EMAILS`(쉼표 구분, 소문자 비교)에 없으면 원천을 읽기 전에 403(`NOT_INVITED`: §3.3 닫힌 코드에 「권한 없음」 전용 코드가 없어 허용 명단 밖을 뜻하는 코드를 쓴다). 이 환경변수는 선택이고 기동 fail-closed 목록에 없다(없으면 전원 403). GET이라 `MeteredDb`가 쓰기를 막는다(쓰기 0).
- **날짜 규칙**: 통화는 `started_at`의 KST 날짜에 귀속한다(자정을 넘긴 통화도 시작한 날, `usage_daily`와 같은 규칙). 가입일은 `Account.created_at`의 KST 날짜.

| 행(`metric`) | 분자 / 분모 |
| :--- | :--- |
| `correction_rate_stage1` | 서버가 졸업시킨 수 / 기간 안 정상 통화의 `retrieval_results` 중 `not_elicited`가 아니고 그 사용자의 실수 문서로 확인되는 항목(물어본 표현·모르는 id 제외, 통화당 실수 하나 한 번). 분자는 `Mistake.recent_events`의 `retrieval_stage1_pass`(그 `call_id`, `to=graduated`)만 센다. LLM 원시 `outcome='self_correct'`는 앵무새·stage≠1·증거 없음으로 서버가 막아도 `retrieval_results`에 남으므로 분자로 쓰지 않는다(S3-2 커밋 경로는 바꾸지 않았다) |
| `same_mistake_recurrence_rate` | `to`까지 지난 7일 동안 `due_call`·`graduated`였던 실수 중 그 창 안 정상 통화에서 그 상태로 재발(`review_repeat`)한 수 / 그 실수 수. 창 동안의 상태는 `recent_events`(최근 20건)로 되짚는다 |
| `d1_retention`·`d7_retention` | 가입일이 기간 안인 real 계정 중 가입 다음 날(D1) / 다음 날부터 7일 안(D7)에 통화를 건 수 / 관찰 창이 시작된(가입 다음 날 ≤ 오늘) 코호트 수. 가입 당일 통화는 재방문이 아니다. 「통화를 건」은 `created`·`connecting`·`failed`가 아닌 통화 |
| `access_rate` | `last_seen_date == to`인 활성 real 계정 / 가입일 ≤ `to`인 활성 real 계정. `last_seen_date`는 마지막 접속일 하나라 `to`가 오늘일 때 정확하다 |
| `avg_call_sec_qualified`·`avg_call_sec_unqualified` | 복기가 끝난 통화(`qualified`가 정해짐)의 `duration_sec` 합 / 통화 수를 정상·비정상으로 나눠 |
| `daily_cost_per_user_usd` | 통화 원가(`cost_usd`, 복기 전이면 `live_cost_usd`; Live+STT+복기) + 강의(`LectureJob.cost_usd`) + 코치(`UsageDaily.coach_cost_usd`) / 활성 real 계정의 기간 안 사용자·일 수(가입 당일 포함) |
| `weekly_calls_per_active_user` | `to`까지 지난 7일 정상 통화 수 / 그 7일에 통화를 건 real 사용자 수 |
| `cost_per_qualified_minute_usd` | 기간 통화 원가 + 강의 원가 / 기간 정상 통화 분 |

- 정상 통화 = `qualified=true`(3분 이상 + 정상 종료). 비정상·3분 미만 통화는 교정률·재발률의 분자·분모에서 빠진다. 공식 열람률은 `GET /api/metrics` 행이 아니라 `server/modules/metrics/openRate.ts`(S5-1, §17)가 따로 계산한다.
- **알려진 한계**: 교정률 분모는 LLM이 「유도했다」고 낸 항목이라, `live_fallback` 전사나 VERBATIM 증거가 없어 서버가 판정하지 않은 시도도 분모에 남는다(보수적으로 낮게 나온다). 실수 이력은 최근 20건만 남으므로 오래된 실수의 창 시작 상태는 이력이 잘린 만큼 부정확할 수 있다. 읽기 수는 real 계정 수에 비례한다(계정마다 통화·실수 질의 2회).
- **클라이언트**: `/metrics`(`Metrics.tsx`): 기간 선택, 행별 값·분자/분모, 분모 0은 「—」.
- **시험**: `tests/server/metrics/metrics.test.ts`(고정 데이터 기대값, test 계정 0건 반영, 서버가 앵무새로 막은 self_correct는 분자 0, 쓰기 0·직계 컬렉션 질의만, 미설정·미일치 403, 자정 걸친 통화·가입 당일 통화·분모 0).

## 14. 강의 엔진: 잡 상태 머신·파이프라인 (S4-1)

- **위치**: `server/modules/lecture/`(LectureModule). 쓰기는 `lecture_jobs/*` 전체, 강의 문서의 비미디어 필드, 실수의 `status`·`last_lecture_date`, 사용량의 `lecture_success`·`tts_sec_success`·`tts_sec_failed`. 강의 문서의 `playable`·`drive_*`·`drive_verified_at`·`expires_at`은 MediaModule 함수(`lectureMediaFields`·`writeLectureMedia`)로만 쓰고, 업로드·검증·삭제는 `uploadMedia`·`deleteDriveFile`만 거친다. 시간 기다림(`setTimeout`)은 모듈에 없다: Flex 20초·조각 90초는 어댑터(`adapters/tts.ts`)의 `AbortSignal`로 끊는다.
- **잡 생성**(`jobCreate.ts`·`select.ts`): API-40 `lectures/run`만 만든다(복기는 만들지 않는다). 04:00(KST) 전 실행은 아무것도 읽지 않는다. 재료는 그날 04:00 스냅샷의 `status=due_lecture && origin=normal_call`이고, `due_lecture`에 들어온 시각(또는 `review_promote`)이 04:00보다 늦으면 다음 날로 넘긴다. 우선순위 재발(`review_repeat`) > 다시 말해 보기 실패(`retrieval_fail`) > 신규, 같은 종류는 오래된 순, 최대 4개. 0건이면 잡을 만들지 않는다(중단 통화 실수만 있으면 잡 없음). 키 `lecture_jobs/{uid}_{date}` 하나라 같은 날 두 번 불러도 멱등이다.
- **잡 상태 머신(SM-3)**:

| 전이 | 조건 |
| :--- | :--- |
| (없음) → `pending` | 04:00 이후 실행, 재료 ≥ 1 |
| `pending` → `generating` | 트랜잭션으로 `lease_until=지금+150초`, `lease_epoch+1` |
| `generating` → `generating` | 리스가 비었거나(반납·쿨다운 뒤) 150초 지남 → 다른 실행자가 `lease_epoch+1`로 인수 |
| `generating` → `ready` | ready 커밋(아래) |
| `generating` → `failed` | `stage_attempts_exhausted`·`upload_attempts_exhausted`·`AUDIO_TOO_LARGE`·`TTS_FAILED_CAP`, 매번 `LECTURE_FAILED` 경보(같은 날·코드 1건) |
| `ready` → `generating` | 수동 재생성(`trigger=manual_regen`, `attempt_no=2`, 당일만). 대본부터 새로 |
| `failed` → `generating` | 수동 재시도. 저장된 대본·퀴즈를 두고 실패한 단계부터, 시도 수 0부터 |

- **펜싱**(`lease.ts`): 모든 단계 저장·실패 전이·실패 합성 초 기록·ready 커밋은 트랜잭션 안에서 `status=generating && lease_epoch==내 epoch`를 다시 읽고 쓴다. 어긋나면 `LeaseLostError`로 아무것도 쓰지 않는다. 연장은 단계 저장과 TTS 조각 사이 하트비트(60초)로 한다. 업로드 뒤 커밋에서 리스를 잃으면 방금 올린 파일을 바로 지운다.
- **파이프라인**(`runner.ts`):
  1. `script`(`script.ts`): 모델(`lecture_script`)은 인사·이유·대화·따라 말하기·마무리 칸만 JSON으로 채우고, 서버가 고정 순서(아침 인사 > 지난 통화에서 틀린 표현 > 어색한 이유와 알맞은 표현 정정 > 두 사람 예문 dialogue > 따라 말하기 > 다음 틀린 표현부터 반복 > 마무리)로 조립한다. 첫 항목은 「지난 통화에서 틀린 표현」, 다음부터 「다음 틀린 표현」으로 시작하고 틀린·알맞은 표현 문장은 실수 문서 값을 그대로 읽는다. 재료 1개면 대화·따라 말하기 2세트. 괄호·대괄호·별표 연출, 화자 머리말, 줄바꿈은 지우고 「어제 통화」는 「지난 통화」로 바꾼다. `script_text`는 `화자: 말` 한 줄씩.
  2. `quiz`(`quiz.ts`): 인출 확인 1~3문항. 정답 `expected_phrase`는 서버가 `natural_phrase`로 채운다. 업로드보다 먼저라 퀴즈 실패로 파일만 남는 일이 없다.
  3. `tts`(`tts.ts`·`lengthFit.ts`·`audioStore.ts`): 같은 화자의 줄을 600자 이하 조각으로 묶어 합성(스타일·화자는 `speechMetadata`만). 조각이 대본 기반 예상(초당 10자 [추정])의 50% 미만이면 `NO_AUDIO`. 조각 합 + 300ms 간격으로 길이를 재서 360~370초면 그대로, 352~360초면 마무리 뒤 무음(≤8초)을 붙여 360초, 그 밖이면 대본만 길이 보정(`length_correction`)해 **1회만** 다시 합성한다(이 재합성도 `stage_attempts`에 센다). 보정본 합성도 범위 밖이면(조각 합 판정이든 인코딩 뒤 길이든) 커밋하지 않고 더 보정·합성하지 않은 채 `failed(stage_attempts_exhausted)`. 보정 여부는 스키마 필드를 늘리지 않고 `last_error` 앞머리 표시(`LENGTH_CORRECTED`, 형식 `표시;오류코드`)로 남기며, 다른 오류가 `last_error`를 덮어써도 표시는 보존된다(로컬 파일은 표시로 쓰지 않는다). 보정 LLM이 일시 실패(429·타임아웃)면 `LENGTH_PENDING=<초>` 표시로 10분 쿨다운하고 다시 시작하면 보정부터 한다. 그 밖의 보정 실패는 `failed(LENGTH_CORRECTION_FAILED)`. 어느 쪽이든 수정 전 대본을 다시 합성하지 않는다. 표시는 ready 커밋·재생성(`last_error=null`)에서 지워진다. 24kHz → 44.1kHz 선형 리샘플 → `encodeMp3`(192k CBR 모노). 15MB를 넘으면 `failed(AUDIO_TOO_LARGE)`. 최종 mp3와 `.json`(바이트·SHA-256·길이·대본 해시)을 로컬(`/tmp/onecall-lecture/`)에 두고 업로드한다. 업로드 재시도 때 파일이 없거나 대본 해시가 다르면 저장된 `script_text`로 TTS부터 다시 한다. 업로드를 이미 시도한 잡(`upload_attempts > 0`)의 이 재합성 초는 `tts_sec_failed`에 더한다(600초에 닿으면 `failed(TTS_FAILED_CAP)`). 같은 합성을 뒤에 길이·크기로 버려도 두 번 더하지 않고, 커밋되면 최종 초는 `tts_sec_success`에도 들어간다. 수동 재생성은 `upload_attempts`를 0으로 되돌리므로 손실로 보지 않는다.
  4. 업로드·검증(`uploadMedia`): `{date}_v{n}.mp3`. `deferred`(드라이브 429·403)는 그 시각, 그 밖의 실패(검증 실패 파일은 MediaModule이 바로 지움)는 10분 뒤 다시. 15회째 실패 뒤, 또는 자동 잡이 06:30(KST)을 넘겨 재시도하면 `failed(upload_attempts_exhausted)`.
  5. ready 커밋(`readyCommit.ts`, 트랜잭션 1회): 강의 문서(대본·퀴즈·오디오 메타·`version_no` + MediaModule 필드 6개), 그날 첫 ready면 재료 실수 `due_lecture → due_call` + `last_lecture_date`(SM-2, 재생성은 실수를 건드리지 않음), `lecture_success +1`·`tts_sec_success += 최종 길이`, 잡 `ready`·`stage=done`·리스 반납. 커밋 뒤에만 옛 본 mp3를 지운다.
- **시도·실패 규칙**: `stage_attempts`는 지금 단계의 시도 수(첫 시도 포함 최대 3, 단계를 넘기면 0). 단계 실패는 같은 실행 안에서 바로 다음 시도로 간다. 일시 실패(`STEP_TIMEOUT`·429)는 시도에 넣지 않고 리스를 반납하며 `next_retry_at=+10분`. TTS뿐 아니라 대본·퀴즈·길이 보정 LLM도 같다: `classifyLlmTransient`(`adapters/llm.ts`)가 `AbortError`·`TimeoutError`를 `STEP_TIMEOUT`, HTTP 429를 `RATE_LIMITED`로 가려내고(`GeminiLlmError`는 원래 오류를 `cause`로 보존), 강의 LLM은 안쪽 재호출 없이 바로 쿨다운한다. 형식·조립 거부는 그대로 단계 실패다. 복기 등 다른 LLM 호출의 동작은 바꾸지 않았다. 예산(240초)은 단계 경계에서만 본다(넘으면 리스를 반납하고 멈춘다).
- **상한**: 성공 강의 real 2회·test 5회, 성공 합성 real 1,200초·test 3,000초(재생성 요청 때 `tts_sec_success + 370 > 상한`이면 `429 CAP_TTS`), 실패 합성 하루 600초(둘 다). 실패·폐기 합성 초(실패한 시도에서 받은 조각, 길이 보정으로 버린 합성, 크기 초과로 버린 합성)는 `tts_sec_failed`에만 더하고, 600초에 닿으면 그날 TTS를 멈추고 `failed(TTS_FAILED_CAP)`.
- **API**: API-40 `POST /internal/jobs/lectures/run` `{}` → `{remaining, processed}`(잡 생성 → 당일 실행 가능 잡을 예산 안에서 하나씩). API-24 `POST /api/lectures/:date/regenerate` `{confirm:true}` → 240초 안 ready면 `200 {status:'ready'}`, 아니면 `202 {status:'generating'}`(쿨다운·양보·건너뜀·리스 상실 포함). 동기 실행이 failed로 끝나면 `503 INTERNAL`(표준 오류 본문 `{error, message_ko}`, `status:'failed'` 응답 없음). `409 NOT_TODAY`·`NOT_READY`(생성 중), `404`, `429 CAP_LECTURE`·`CAP_TTS`, 엔진 없으면 `503 MAINTENANCE`. GET은 생성을 시작하지 않는다.
- **알려진 한계**: 커밋과 옛 본 삭제 사이에 프로세스가 죽으면 옛 mp3가 고아로 남는다(만료·고아 점검이 잡는다). 낭독 속도 계수는 실측 전 [추정]이다. 실제 Gemini TTS로는 아직 돌려 보지 않았다.
- **시험**: `tests/server/lecture/`(잡 생성 경계 03:59·04:00·04:01, 재시작 지점·일시 실패, 길이 경계 351·352·359·360·370·371·ffprobe, 길이 보정 1회(250초 두 번 → 보정 1·합성 2·failed, 보정 일시 실패 쿨다운·비일시 실패), 로컬 파일 손실 재합성의 실패 초·상한, 대본·퀴즈 LLM 429·타임아웃 쿨다운, API-24 failed → 503, 커밋 원자성·퀴즈 실패·검증 실패, 재생성, Flex 대체, 리스 인수·펜싱·이중 저장 0, 실패 합성 경계 599·600·601).

## 15. 내부 잡·폴러·독립 감시 (S4-2, ADR-004)

- **공통 계약**(§5.2): `/internal/*`는 `X-Internal-Secret`(없거나 틀리면 같은 404, 분당 10회 초과면 `INTERNAL_AUTH_FAILED`). `/internal/jobs/*`는 라우터의 `internalJob`(`server/internal/router.ts`)을 거친다: 호출마다 `markInternalRun`(`server/modules/lecture/systemState.ts`, LectureModule)이 `system_state/main.last_internal_run_at`을 갱신하고(문서가 없으면 `maintenance=false`로 생성, 있으면 `maintenance`는 그대로), 유지보수 중이면 `503 MAINTENANCE`. 각 run은 240초 예산 안에서 `{remaining, processed}`.
- **API-40 `lectures/run`**(`jobs/lecturesRun.ts`·`modules/lecture/batch.ts`): 예산은 잡 사이와 단계 경계에서 본다. 진행 중이던 단계는 끝까지 하므로 한 호출의 넘김은 단계 하나까지다. `remaining`은 손대지 못한 실행 가능 잡 수(쿨다운 중인 잡은 세지 않는다).
- **API-41 `lectures/preflight` `{date?}`**(`jobs/preflight.ts`·`modules/media/preflight.ts`, MediaModule): 쿼터 확인 → 그날 `playable=true`이고 오늘 아직 프리플라이트 감사가 없는 파일마다 휴지통·크기·SHA-256(강의 메타 `audio_bytes`·`audio_sha256`)·Range 0~16383이 206인지 확인. 실패하면 같은 요청에서 3회까지, 끝 결과 `MediaAudit(preflight)` 1건, 최종 실패면 `playable=false` + `DRIVE_VERIFY_FAILED`(파일은 지우지 않는다). 인증 거부는 감사·`playable` 없이 `DRIVE_AUTH_FAILED`만 올리고 멈춘다. 응답 `{remaining, processed, failed}`.
- **API-45 `GET /internal/status?date=&kind=`**(`server/internal/status.ts`): 쓰기 0건. `lectures`는 그날 `lecture_jobs` 상태별 수(`targets`=잡 수)와 `playable` 강의 수, `preflight`는 그날(KST 00:00~24:00) 프리플라이트 감사의 파일별 마지막 결과, `deliveries`는 강의 문서의 `delivered_at`·`delivery_skipped`(`not_delivered`는 `playable=true`·미발송·`no_subscription` 아님)와 `not_playable`(잡은 있는데 재생 가능 강의가 없는 수), `reviews`는 지금의 `ended`·`ended_interrupted` 수와 고착 통화 수(live 2분·준비 60초 초과). `kind=real|test`를 주면 그 종류 계정만 센다.
- **API-46 `GET /internal/alerts?since=`**(`server/internal/alerts.ts`): `created_at >= since`인 `ops_alerts`를 만든 순서로(최대 200건). `since`는 KST 날짜(그날 00:00)나 ISO 시각, 없으면 오늘 00:00 KST. 한 건은 `{key, date, code, account_kind, detail, created_at(ISO)}`이고 `key`가 문서 ID(감시의 중복 전송 방지 키)다. 쓰기 0건(보냈음은 감시의 로컬 상태 파일만 안다).
- **test 경보**: `server/config/caps.ts`의 `TEST_ALERTS_ENABLED=true`(S4~S6)일 때만 `raiseOpsAlert`가 test 계정 경보를 만든다. S7에서 끈다.
- **`ops/` 박스 코드**(Python 표준 라이브러리, `ops/README.md`): `poller/run.py`와 `watcher/run.py`는 한 번 실행 = 한 틱. `while`·자기 호출이 없고(시험이 AST로 확인), 같은 날 한 번만 할 일은 `DayState` 플래그(날짜가 바뀌면 초기화, 보낸 경보 키는 3일 보관), 겹친 실행은 `RunLock`(flock)으로 건너뛴다. 주소·비밀·알림 명령은 설정에 환경 변수 이름만.

| 잡 | 폴러 첫 호출(KST) | 반복 | 당일 종료 |
| :--- | :--- | :--- | :--- |
| `lectures/run` | 04:00 | `remaining>0` 즉시(30회 상한), 아니면 10분 틱. 끝난 뒤에도 `pending+generating>0`이면 다시 | 호출 뒤 `GET status`에서 `pending+generating=0` |
| `media/run` | 04:00 | 10분 틱 | 없음 |
| `lectures/preflight` | 06:30 | 10분 틱(이미 확인한 파일은 서버가 건너뜀) | 대기열이 비고 생성 점검도 끝남 |
| `deliveries/run` | 07:00(`deliveries_enabled=true`일 때) | 12:00 정각 점검까지 10분 틱(12:00:59까지 포함, 12:01부터 안 부름) | 없음(S5-1: 늦은 재생 가능·5xx 재시도를 놓치지 않게 창 안 틱마다) |
| `reviews/run` | 하루 내내 | 10분 틱 | 없음 |

| 감시 점검 | 시각 | 알림 |
| :--- | :--- | :--- |
| 새 경보 중계 | 매 실행 | 경보마다 1회(test는 「[TEST]」), 전송 실패면 다음 실행이 다시 |
| 폴러 생존 | 04:30 이후 | `last_internal_run_at`이 30분 넘게 없으면 날짜당 1회 |
| 프리플라이트 결과 | 06:45 이후 첫 실행 | real·test 따로. 실패가 있으면 그 종류에 날짜당 1회(test는 「[TEST]」). 전송이 실패하면 그 종류의 당일 종료를 남기지 않고 다음 실행이 다시 시도 |
| 미발송·재생 불가 | 07:15 이후 첫 실행 | real·test 따로, 재생 불가(+발송 도입 뒤 미발송)가 있으면 날짜당 1회. 전송이 실패하면 그 종류의 당일 종료를 남기지 않고 다음 실행이 다시 시도 |
| 서버 응답 | 매 실행 | 3번의 실행 연속 실패면 날짜당 1회 |

- **시험**: `tests/server/internal/{lecturesRun,preflight,status,alerts,auth}.test.ts`(예산·`remaining`, `last_internal_run_at`·503, 재시도·감사·`playable=false`, GET 10회 쓰기 0, 새 경로의 404·분당 상한), `ops/tests/{test_poller,test_watcher}.py`(30회 상한·31번째 없음, 오류·타임아웃 비반복, 503, 당일 종료·낮 재구동, 잠금, 재귀 없음, 1회 전송·「[TEST]」·날짜 경계, 고정 시계 리허설 04:00 → 06:30 → 07:15).

## 16. 강의 페이지·재생 프록시·열람 이벤트 (S4-3)

- **재생 프록시**(`server/api/lectures.ts` API-23 `GET /api/lectures/:date/audio`): 세션 쿠키로만 열린다. 세션 uid 경로의 강의 문서에서 `playable=true`·`drive_file_id` 있음·만료 전(`expires_at`)일 때만 `modules/media/proxy.ts`의 `readPlaybackRange`(API-15와 같은 통로, 시그니처 그대로)로 드라이브 Range를 읽어 바이트를 그대로 `pipe`한다. 재인코딩 없음. `Range`가 있으면 206 + `Content-Range`, 없으면 200 전체(S0-2, 다운로드도 같은 경로). 끝이 파일 끝을 넘으면 파일 끝으로 자르고, 시작이 파일 끝 이상이면 416. 헤더는 `Content-Type: audio/mpeg`, `Cache-Control: private, no-store`, `Accept-Ranges: bytes`, `Content-Length`. 강의가 없거나 재생할 수 없거나 남의 날짜·잘못된 날짜면 404. 드라이브 5xx·타임아웃·206 아님·인증 거부면 `503 DRIVE_UNAVAILABLE`이고 Firestore에 쓰지 않는다(구조화 로그 `stage=lecture_audio` 코드만. `MediaAudit`·`ops_alerts`는 다음 `media/run`·프리플라이트가 기록). 응답 본문·헤더·로그에 드라이브 파일 ID·경로·주소·토큰을 싣지 않는다. `Range` 해석은 `modules/media/range.ts`의 `parseRange`로 API-15와 함께 쓴다.
- **API-22 `GET /api/lectures/:date`**(`modules/lecture/view.ts`): 강의·잡 문서 읽기 2회, 쓰기 0, 잡 시작 0. `{status, playable, script_text?, quiz_items, version_no}`. 강의가 없으면 `none`(잡 없음·실패) 또는 `pending`(잡 대기·생성 중)만, 강의가 있으면 `ready`, 재생성 중이면 `generating`(옛 본은 그대로 재생). 퀴즈는 최대 3문항의 `prompt_ko`·`expected_phrase`만(실수 ID 없음). 파일이 만료돼도 대본은 보인다.
- **열람 이벤트 4종 API-25~28 `POST /api/lectures/:date/{open,play,complete,download}` `{}`**(`modules/lecture/events.ts`, LectureModule 소유 필드 `opened_at`·`played_at`·`completed_at`·`downloaded_at`): 트랜잭션 안에서 읽고 그 필드가 비어 있을 때만 그 필드 하나를 쓴다(첫 시각만). 같은 필드를 다시 부르면 쓰기 0으로 204. 강의가 없으면 404(쓰기 0). CSRF·Origin 검사는 다른 쓰기 API와 같다.
- **클라이언트**(`client/src/pages/Lecture.tsx`, 경로 `/lecture/:date`): `<audio preload="metadata" src="/api/lectures/:date/audio">`가 Range로 받아 바로 재생한다(통째로 받아 둔 뒤 재생하지 않는다). 다운로드는 같은 프록시 경로의 `<a download>`. 열람(화면 진입)·재생 시작(`play`)·끝까지 재생(`ended`)·다운로드 클릭 때 서버 API만 부르고 Firestore에 직접 쓰지 않는다. 인출 퀴즈 1~3문항은 화면 안에서 「정답 보기」로만 답을 연다. 「강의 다시 만들기」는 확인 문구 뒤 API-24를 부른다. `playable=false`면 재생 영역 대신 안내와 대본을 보여 준다.
- **시험**: `tests/server/media/proxy.test.ts`(수용 1: 206·헤더·바이트 일치·다운로드 200·범위 초과·416·공개 링크 0·남의 날짜 404·쓰기 0, `parseRange`), `tests/server/api/lectures.test.ts`(수용 2·3·4: 4종 첫 시각·반복 쓰기 0·남의 계정 404·클라이언트 Firestore 쓰기 0, 업로드 미완·프리플라이트 실패·만료 → `playable=false`, GET 쓰기 0·잡 생성 0·재생성 중 열람), `tests/server/lecture/audioProxy.test.ts`(수용 5: 드라이브 500·타임아웃·206 아님·401 → 503·쓰기 0·감사·경보 0).

## 17. 웹 푸시 발송·07:15 경보·공식 열람률 (S5-1)

- **어댑터**(§3.4 `PushSender`, `server/adapters/pushSender.ts`): `send(sub, {date, url}, {ttlSec, urgency})` → `{status}`. 운영은 `server/adapters/push/webPush.ts`(표준 Web Push `web-push` 라이브러리, VAPID, 한 건 10초 시간 초과). 푸시 서비스의 HTTP 오류는 상태 그대로 돌려주고, 상태 없는 실패(네트워크)는 키·주소 없는 오류로 던진다. 시험은 `server/adapters/mock/mockPushSender.ts`(네트워크 없음, 주소별·순서별 응답, `beforeSend` 경합 훅). FCM·앱 푸시·카카오 알림톡·LMS는 없다. 운영자 텔레그램은 발송 성공에 넣지 않는다.
- **VAPID**: `ONCALL_V2_VAPID_PUBLIC_KEY`·`ONCALL_V2_VAPID_PRIVATE_KEY`·`ONCALL_V2_VAPID_SUBJECT`는 `REQUIRED_SECRETS_V2_STARTUP`에 들어가 새 서버(`server/index.ts`) 기동 때 하나라도 비면 listen 전에 `exit(1)`(이름만 로그). 게시 진입점(루트 `server.ts`)은 이 목록을 쓰지 않아 영향이 없다. 값은 로그에 쓰지 않는다. 공개 키는 비밀이 아니라 `GET /api/push/vapid-public-key`(세션 필요, 계약 표 밖의 읽기 전용 보조 경로: 브라우저 `applicationServerKey`에 필요하고 계약 표에 전달 경로가 없다)로만 내려 준다.
- **구독**(E-03, AccountModule `server/modules/account/pushSubs.ts`, API `server/api/push.ts`): API-29 `POST /api/push/subscribe` `{endpoint(https), keys:{p256dh, auth}, ua(≤512)}` → `accounts/{uid}/push_subs/{sha256(endpoint)}`를 통째로 덮어쓴다(쓰기 1, 재구독도 문서 1개, `gone`도 `active`로 돌아간다). 형식이 틀리면 400. API-30 `POST /api/push/unsubscribe` `{endpoint}` → 그 문서 삭제(없어도 204). uid는 세션에서만. 발송 결과는 트랜잭션 안에서 다시 읽어 같은 키일 때만 `last_ok_at`(2xx) 또는 `status='gone'`(404·410)을 쓴다(그사이 해지·재구독이면 쓰지 않는다).
- **API-44 `POST /internal/jobs/deliveries/run` `{}`**(`server/internal/jobs/deliveriesRun.ts`): 응답 `{remaining, processed, sent, skipped}`. 창은 그날 KST 07:00 이상 ~ 12:01:00 미만(`DELIVERIES_FROM_KST`·`LATE_DELIVERY_UNTIL_KST`, 「12:00까지」는 12:00 정각 점검 포함). 창 밖이면 아무것도 보내지 않고 0. 대상은 사용 중지가 아닌 계정의 그날 DailyLecture 중 `playable=true`·`delivered_at` 없음. 활성 구독이 없으면 `delivery_skipped='no_subscription'`(07:15 알림 제외, 일일 요약용). 있으면 구독 전부에 TTL 21600초·urgency high·`{date, url:'/lecture/YYYY-MM-DD'}`(비밀값 없음)를 보내고 2xx가 하나라도 있으면 `delivered_at`·`delivered_channel='web_push'`(건너뜀 표시는 지움, LectureModule `modules/lecture/delivery.ts`, 트랜잭션 안 재확인으로 멱등). 전부 5xx·429·네트워크면 아무것도 쓰지 않고 다음 10분 점검이 다시 보낸다(`remaining`에 넣지 않아 같은 틱 30회 재호출을 막는다). 발송 도중 재생성이 끝나도 발송 필드는 재생성이 건드리지 않으므로 기록은 한 번이다.
- **07:15 경보**: 07:15 이후 실행에서 ① 이번 실행 뒤에도 미발송인 대상(활성 구독 있음) ② 그날 강의 잡은 있는데 재생할 강의가 없는 계정을 real·test 따로 모아, 있으면 `DELIVERY_MISSED`를 날짜·종류당 1건(`ops_alerts/{date}_DELIVERY_MISSED`, test는 `{date}_TEST_DELIVERY_MISSED`). 상세는 `not_sent=N not_playable=M uids=<sha256(uid) 앞 8자>`만(PII 없음). `no_subscription`은 빠진다. 감시(`ops/watcher`)는 이 경보를 1회 중계하고, 따로 07:15 이후 첫 실행의 `GET /internal/status`만으로 07:15 점검을 한다(그 뒤 상태 변화로 다시 알리지 않는다).
- **폴러**(`ops/poller/run.py`): `deliveries_enabled=true`일 때 07:00 ≤ t, `not_after_minute(t, '12:00')`(`ops/common/schedule.py`, 12:00:59까지 참)인 틱마다 `deliveries/run`을 부른다. 예전의 당일 종료 플래그(`deliveries_done`)는 없앴다: 아직 재생 가능하지 않은 강의는 상태의 `not_delivered`에 잡히지 않아 「미발송 0」으로 일찍 끝내면 07:05·11:59에 재생 가능해진 강의를 놓친다. 10분 틱이라 11:59 재생 가능 강의는 12:00 틱이 보내고, 12:01 재생 가능 강의는 다음 틱 12:10이 창 밖이라 보내지 않는다. 기존 시험의 「12:00 정각 호출 없음」 기대는 이 이유로 「12:00 호출 있음, 12:01·12:10 없음」으로 바꿨다.
- **공식 열람률**(`server/modules/metrics/openRate.ts` `computeOpenRate(db, date)`, 읽기만): real 계정만. 분모 = 그날 발송 성공(`delivered_at`이 그날 안) 수, 분자 = 그중 `opened_at`이 그날 [00:00, 다음 날 00:00) KST 안인 수(23:59:59 포함, 다음 날 00:00:00 제외). 발송 전에 먼저 열었어도 그날 안이면 분자에 든다(`opened_at`은 S4-3 열람 이벤트가 첫 시각만 남기고 발송은 건드리지 않는다). `rate_pct`는 0~100, 분모 0이면 null. 발송 성공 없이 그날 연 수는 `unsent_open_count`로 따로 낸다. `GET /api/metrics`의 10행에는 넣지 않았다(응답 계약 그대로).
- **클라이언트**: `client/public/sw.js`(push → 알림 「오늘의 강의가 준비됐어요」, 누르면 같은 출처의 `/lecture/YYYY-MM-DD`만 연다, 캐시 없음), `client/public/manifest.webmanifest`(standalone, 홈 화면 추가용), `client/index.html`의 manifest 링크(V2 클라이언트 것, 루트 `index.html`은 그대로), `client/src/push/enablePush.ts`(DOM 없는 켜기 로직 `enablePushWith(deps)`: 권한 요청(버튼 누름 안) → 서비스 워커 등록 → 공개 키로 구독 → API-29. 단계마다 던지지 않고 `{state, notice}`를 돌려주고, 허용 창 닫힘(`default`)·거부·구독 실패·서버 오류·제한 시간(허용 창 60초, 나머지 20초 `[제안치]`)마다 사용자용 문구 `PUSH_NOTICE`를 낸다), `client/src/push/subscribe.ts`(브라우저 연결 `browserPushDeps()`, 끄기는 API-30 뒤 브라우저 구독 해지), `client/src/push/PushSetup.tsx`(`PushSetupView`가 `notice`를 `role="alert"`로 보여 줌), `client/src/push/iosGuide.ts`(iOS 16.4 미만 업데이트 안내, 16.4 이상 사파리 탭은 「홈 화면에 추가」 안내, 홈 화면 앱이면 켜기), `client/src/push/PushSetup.tsx`(온보딩은 안내만, 설정에서 켜기·끄기).
- **시험**: `tests/server/push/deliveries.test.ts`(수용 1·2·5, 엣지 5종), `tests/server/push/subscription.test.ts`(수용 7), `tests/server/push/openRate.test.ts`(수용 4), `tests/server/config/env.test.ts`(수용 6), `ops/tests/test_poller.py`·`test_watcher.py`(수용 3·5), `tests/client/push/{iosGuide, enablePush}.test.ts`·`pushSetupView.test.tsx`. 실제 푸시 서비스로는 보내지 않는다(모의 PushSender).

## 18. 비용 가드: 하루 상한·429 건수·원가·일일 요약 (S5-3)

- **상한 표**(`server/config/caps.ts` `DAILY_CAP_TABLE`, §6.3 값 그대로): 버킷은 계정 종류다.

  | 카운터(`usage_daily`) | real | test | 429 코드 | 소유 모듈(쓰기) |
  | :--- | ---: | ---: | :--- | :--- |
  | `call_sec`(순사용 = `call_sec_used − call_sec_refunded`, 0 아래로 안 감) | 600초(확정) | 1800초([제안치]) | `CAP_CALL_SEC`(남은 60초 미만이면 시작 거부) | CallModule |
  | `call_starts` | 8회([제안치]) | 8회([제안치]) | `CAP_CALL_STARTS`(9번째) | CallModule |
  | `lecture_success` | 2회(확정) | 5회([제안치]) | `CAP_LECTURE`(3번째, 수동 재생성) | LectureModule |
  | `tts_sec_success` | 1,200초(확정) | 3,000초([제안치]) | `CAP_TTS`(한 편 최대 370초를 더해 넘으면) | LectureModule |
  | `tts_sec_failed`(성공분과 따로) | 600초(TG 4512 2-3) | 600초 | `CAP_TTS`(600초에 이르면), 잡은 `failed(TTS_FAILED_CAP)` | LectureModule |
  | `coach_msgs` | 40건([제안치]) | 40건([제안치]) | `CAP_COACH`(41번째) | PlanModule |

  §6.3이 시작 횟수·코치 건수를 real·test로 나누지 않아 두 버킷이 같은 값이다(값을 새로 정하지 않았다). 카운터가 계정별 문서라 test 계정이 다 써도 real 계정에는 영향이 없다.
- **판정 공통**(`server/modules/caps/`): `buckets.ts`(버킷 = 계정 종류, 표 한 열), `limits.ts`(순수 판정 `callStartCap`·`lectureGenerateCap`·`coachMessageCap`·`ttsSuccessWouldExceed`·`ttsFailedCapReached`·`netCallSec`, 경계는 「상한값까지 허용, +1이 429」), `errors.ts`(`CAP_*` 문구, 코치용 `CapExceededError` 429), `cap429.ts`, `coach.ts`. 카운터 증가는 각 소유 모듈 함수만 한다(`txIncrementCallUsage`·`txIncrementLectureUsage`·PlanModule `server/modules/plan/coachUsage.ts` `txIncrementCoachUsage`). 시작 판정은 API-10 트랜잭션 안에서 다시 해서 같은 순간 두 시작이 와도 9번째는 통과하지 못한다(코치도 같은 방식).
- **API 연결**: API-10 `POST /api/calls` → 429 `CAP_CALL_SEC`·`CAP_CALL_STARTS`(통화 문서·`call_starts` 기록 없음). API-24 `POST /api/lectures/:date/regenerate` → 429 `CAP_LECTURE`·`CAP_TTS`. 코치 `admitCoachMessage`(`modules/caps/coach.ts`)는 S5b-1 `POST /api/coach/chat`이 LLM 호출 전에 부를 연결점만 둔다(코치 기능은 이 단계 범위 밖). WS init의 재확인(남은 초)은 S2-2 그대로다(시작 횟수는 API-10에서 이미 셌다).
- **서버 이상 끊김 제외**: `server_restart`·`engine_error`·`instruction_missing`은 쓴 초만큼 `call_sec_refunded`에 더해 10분 상한에서 빠진다(S2-2 `endMapping`, `reviews/run` 고착 정리 포함). 보상분이 사용분보다 커도 순사용은 0(남은 상한이 상한보다 커지지 않는다).
- **429 건수**(`UsageDaily.cap_429_count`, E-19 [보완 확정안]): 개인 상한 429마다 `cap429.ts` `recordCap429`가 별도 트랜잭션으로 +1(쓰기 1). 소유 모듈은 §3.6 #25 확인 대기라 필드 소유표(`tests/server/ownership.test.ts`)에는 올리지 않았고, 이 함수 하나만 쓴다. 기록이 실패해도 429 응답은 그대로다(구조화 로그만). **개인 상한 429는 `ops_alerts`를 만들지 않는다.**
- **원가 집계**(`server/modules/cost/costAlert.ts`, 읽기만): 한 날짜 원가 = 그 종류 활성(`status='active'`) 계정마다 그날 시작한 통화(`started_at` KST, 자정 걸친 통화는 시작일)의 `cost_usd`(복기 전이면 `live_cost_usd`, 실패·재연결 통화 포함) + 그날 `LectureJob.cost_usd` + 그날 `usage_daily.coach_cost_usd`. 마이크로달러에서 반올림해 부동소수 오차로 경계를 넘지 않는다. Live 원가 자체는 S2-1 `server/domain/liveCost.ts`(재연결을 넘어 누적기 하나, 실패한 통화도 관측분 계산)이고, 구 앱 `liveUsage.ts` 원본 테스트 벡터와 같은 값인지 `tests/server/domain/liveCost.test.ts`가 본다.
- **`COST_CAP`**(E-20, TG 4512 7-3): `reviews/run`(API-42) 끝에서 `checkDailyCostCap`이 오늘 real 합계가 `GLOBAL_DAILY_COST_ALERT_USD=25`를 **넘으면**(25.00은 아님, 25.01은 경보) `ops_alerts/{date}_COST_CAP` 1건(이미 있으면 쓰기 0). test 계정 원가는 넣지 않는다. 차단·플래그는 없어서 새 통화·강의 생성은 계속 된다. 확인이 실패해도 잡 응답은 그대로다.
- **API-51 `GET /internal/summary?date=&kind=`**(`server/internal/summary.ts`, 쓰기 0): `{date, kind, calls, cap_429_count, no_subscription_count, retrieval_missed_count, cost_usd}`. 기본 real, 날짜가 없으면 오늘(KST), 잘못된 질의 400, 비밀이 없거나 틀리면 404. `calls`는 그날 시작해 연결까지 간 통화(`live`·`ended`·`ended_interrupted`·`reviewed`), `no_subscription_count`는 그날 `delivery_skipped='no_subscription'` 강의 수, `cost_usd`는 위 원가 합계. 전송 시각·경로는 §3.6 #15 확인 대기라 조회 API만 있다(폴러·감시는 아직 부르지 않는다).
- **시험**: `tests/server/caps/buckets.test.ts`(수용 1), `limits.test.ts`(수용 2·3·7, 동시 시작·동시 코치), `summary.test.ts`(수용 4, API-51), `costAlert.test.ts`(수용 6), `tests/server/domain/liveCost.test.ts`(수용 5, 원본 벡터).

## 19. 빠른 시작: prepare 지시서 캐시·마이크 8초 안내·첫 음성 계측 (S5-2)

- **흐름**: 홈 진입 → `GET /api/home`(14일 세션 쿠키를 서버가 미리 검증, 401이면 로그인) → 동의가 있으면 `POST /api/calls/prepare`(API-09) → 결과가 오면 통화 버튼을 연다. 통화 화면 버튼 → 마이크 권한 요청과 `POST /api/calls`(API-10)를 함께 시작 → WS init → `ready` 뒤 받아 둔 스트림으로 캡처.
- **API-09 `POST /api/calls/prepare`**(`server/api/calls.ts`, `CallService.prepareCall`): 본문 `{}`(다른 키 400) → `200 {instruction_tokens, cache_key}`. 403 동의 없음, 429 `CAP_CALL_SEC`·`CAP_CALL_STARTS`(API-10과 같은 `callStartCap` 판정). Firestore 쓰기 0이라 429 건수(`cap_429_count`)는 여기서 세지 않고 API-10에서만 센다. 읽기: 계획·진도 각 1, 인출 대상 질의(`loadRetrievalTargets`)와 강의 날짜별 1.
- **prepare 캐시**(`server/modules/call/prepareCache.ts`, 서버 메모리만, Firestore에 쓰지 않음):
  - 키 = sha256(`curriculum_id`, 계산된 `next_lesson_index`, 마침 여부, 유효 과 수, Plan 기준점 `anchor_lesson_index`·`anchor_completed_calls`, `lessons_per_call`, `completed_calls`, 인출 대상 해시). 대상 해시 = sha256(대상 순서대로 `[mistake_id, natural_phrase]`).
  - 사용자(uid)마다 마지막 prepare 한 건. 유지 10분(`PREPARE_CACHE_TTL_MS`, §6.3 [제안치]). 만료는 **조회할 때 시각 비교**(나이 ≥ 10분이면 만료, 9분 59.999초는 사용)로 판정하고 타이머로 지우지 않는다. 다른 사용자의 만료 항목은 `put` 때 시각 비교로 지운다.
  - 같은 키가 10분 안에 다시 오면 `Llm.countTokens`를 다시 부르지 않는다.
- **폐기 규칙**(API-10 통화 시작): 최신 계획·진도·대상으로 키를 다시 계산한다. 같으면 캐시 지시서(해시·토큰 그대로)를 쓰고, 다르면(`stale`: 기준점·속도·완료 수·목록 전환·대상만 바뀜) 또는 만료면(`expired`) 그 자리에서 버리고 새 과 지시서를 조립한다(`countTokens` 1회). prepare 없이 시작해도(`miss`) 예전처럼 조립한다. 결과는 `call_created` 로그의 `prepare_cache`(`hit`·`miss`·`expired`·`stale`). 그 뒤 init까지의 통화별 지시서 보관(`PREPARED_TTL_MS`)과 상태 전이·상한 판정은 S2-2 그대로다.
- **통화 버튼**(`client/src/call/prewarm.ts` `callButtonState`, `Home.tsx`): 홈 응답 전, 동의 없음, prepare 진행 중이면 비활성(「서버 확인 중…」). prepare 403·429면 비활성 + 서버 문구. prepare가 그 밖의 이유(네트워크·5xx)로 실패하면 세션은 이미 확인됐으므로 버튼을 연다(API-10이 지시서를 직접 만든다). 401이면 로그인으로.
- **마이크 8초 안내**(`client/src/call/micPermission.ts` `requestMicWithNotice`): `getUserMedia`가 8초(`MIC_PERMISSION_NOTICE_MS`, §6.3) 안에 허용·거부되지 않으면 정각 8초에 안내를 띄운다(7.9초까지 없음). 끝나면 안내를 내리고 타이머를 지운다. 브라우저 타이머다(서버 타이머 금지 규칙과 무관). 통화 화면은 버튼을 누른 순간 권한 요청을 시작해 서버 연결 대기와 겹친다(`audioCapture.ts`가 받아 둔 스트림을 쓴다). `AbortSignal`로 끊으면(통화 요청 실패·소켓 닫힘·화면 떠남) 타이머를 지우고 안내·해제 콜백을 더 부르지 않는다. 권한을 기다리는 사이 통화가 끝났거나 새 통화가 시작됐으면 `CallScreen.startMic`는 늦게 받은 트랙을 닫고 캡처를 열지 않는다(캡처가 열린 뒤 끝난 걸 알면 그 캡처를 닫는다).
- **`t_first_audio_ms`**(E-09, `callService.ts` `CallRuntime`): 통화 발급(API-10 `started_at`, 버튼을 누른 직후 서버가 받은 시각)부터 첫 AI 음성을 클라이언트로 보낸 서버 시각까지(ms). 종료 트랜잭션(쓰기 수 그대로)이 모든 통화에 이 필드를 쓰고, 첫 음성 전에 끝난 통화는 `null`. 계측 훅으로 첫 음성 때 `call_first_audio` 로그(값 포함)를 남긴다. 버튼 클릭부터의 체감 3초 대조는 EL·찬식님 실측이다(이 단계에서 측정하지 않음).
- **시험**: `tests/server/call/prepareCache.test.ts`(수용 1, 키·만료 경계·목록 전환·대상 해시만 바뀜·쓰기 0·403/429), `tests/server/call/wsProxy.test.ts`(수용 2, 실제 소켓과 종료 사유 6종·첫 음성 전 null), `tests/client/call/micPermission.test.ts`(수용 3·4).

## 20. LLM 강의 코치: Plan/Progress 분리와 승인 기반 계획 변경 (S5b-1, ADR-008)

- **Plan / Progress 분리**: `Plan`(PlanModule, `accounts/{uid}/plan/{curriculum}`)은 기준점 `anchor_lesson_index`·`anchor_completed_calls`와 속도 `lessons_per_call`, 표시용 `weekly_pattern`(7요일 불리언 또는 `null`)·`lesson_time`을 둔다. `Progress`(ReviewModule)는 `completed_calls`·`last_normal_call_at`을 둔다. 다음 과는 `lessonPace.nextLessonIndex`로 계산만 한다. 코치 경로의 Progress 쓰기는 0이다.
- **코치 경로**:
  1. `POST /api/coach/chat`(API-31, `server/api/coach.ts` → `modules/plan/coachChat.ts`): 본문 `{coach_session_id?, text(1..1000)}`. 먼저 `admitCoachMessage`(40건 [제안치], 429 `CAP_COACH`)로 센다.
  2. 같은 대화에 대기 카드가 있고 짧은 답(「응」·「아니」·「되돌려」)이면 LLM 없이 처리한다(빠른 승인은 10분·같은 대화만).
  3. 그 밖에는 `Llm.chatWithTools`(역할 `coach`, 시스템 = `prompts/coach_chat.md` + 현재 상태 + 기억, 같은 대화 최근 10개 메시지, 도구 4개). 읽기 도구(`get_progress`, `get_mistake_stats` = 통계 + 레벨)는 서버가 실행해 다시 넘긴다(최대 2회).
  4. 제안 도구 → `domain/coach/progressAdjust.buildProgressProposal`이 한국어 단서로 의도를 고치고(`reconcileProgressIntent`) `before`(제안 순간 위치를 기준점으로 쓴 값)·`after`·안내 문구를 계산한다. 결과: 제안 카드(`PlanChange proposed`), 안내 카드(`postpone`, 쓰기 없음), 되돌리기 카드, 또는 문구만(마지막 과 `pull_forward`, 없는 과 번호 등).
  5. 마지막 트랜잭션: 사용자·코치 메시지 2건, 제안(있으면), 기억(「기억해 줘」면), `coach_cost_usd`.
- **승인 API-32**(`modules/plan/approve.ts`): 트랜잭션에서 제안·Plan·Progress를 읽고 `proposalGate.canApplyPendingProposal`(대기·10분·빠른 답이면 같은 대화) → `planChangeApply.planApplyOutcome`(`sanitizePlanPatch`, `isStaleProgressChange`) → Plan 기준점·속도 + PlanChange `approved{before, after, decided_at}`. 쓰기 2건. 404 / 409 `INVALID_TRANSITION`·`EXPIRED`·`STALE`. 응답 `{plan: {curriculum_id, next_lesson_index, lessons_per_call, curriculum_done}}`.
- **거절 API-33**(`reject.ts`): PlanChange `rejected{decided_at}`만 쓴다(1건). 대기가 아니면 409.
- **되돌리기 API-34**(`revert.ts`): 승인 목록에서 `pickUndoTarget`이 고른 가장 최근 변경만, 그 변경의 항목만 복원한다. PlanChange `reverted{reverted_at}`. 위치 변경 뒤 통화가 있었으면 409 `STALE`.
- **기억 삭제 API-35**(`memory.ts`): `DELETE /api/coach/memory/:id` → 204(쓰기 1), 없거나 남의 것 404. CSRF·Origin 검사는 POST와 같다.
- **상태 API-36**(`state.ts`): `GET /api/coach/state` → `{open_cards(대기 + 10분 안), memories, banner(list_completed > pending_card > none), greeting(absent_2d > sunday_review > none)}`. 쓰기 0.
- **레벨**(`domain/coach/levelEstimate.ts`): 최근 30일·사용자가 지운 실수 제외. 5건 미만이면 `B1_low`(표본 부족). 막힘+한국어 비율 ≥0.5면 `A2`, ≥0.25면 `B1_low`. 졸업률 ≥0.5이고 「너무 단순」 ≥0.5면 `B2`. 나머지는 `B1_high`. 기준값은 모두 [제안치]다. `get_mistake_stats` 결과에만 싣고 저장·표시하지 않는다.
- **이식 출처**: `server/domain/coach/*`는 AICall last-V1 `b167296`의 `src/data/{progressAdjust(1,356줄), coachProposalGate, planChangeApply, lessonPace, planValidation}.ts`(전달 사본과 md5 일치)에서 단일 목록·기준점 모델로 옮겼다. 다수 트랙, QA 미리보기·시스템 제안 분기, 클라이언트 직접 쓰기, 캘린더 연동은 지웠다.
- **화면**: `client/src/pages/Coach.tsx`(`/coach`, 홈 링크). 채팅, 제안 카드 [승인]·[거절], 10분 안내, 되돌리기 카드, 기억 목록·삭제, 결석·일요일 인사, 목록 완료 배너(설정 링크). 목록 전환은 설정 화면에만 있다.
- **시험**: `tests/server/coach/{approve, gate, memory, chat, levelEstimate}.test.ts`, `tests/server/plan/{coachReject, coachState}.test.ts`, `tests/server/domain/coachProgressAdjust.test.ts`, `tests/server/adapters/geminiLive.test.ts`(chatWithTools 어댑터), `tests/emu/coachApprove.emu.test.ts`(`npm run test:emu`, 동시 승인·승인과 복기 경합).

## 21. 코치 토픽 추가: 유효 목록과 `Plan.custom_topics` (S5b-2, ADR-009)

- **유효 목록(`server/domain/coach/effectiveLessons.ts`, `lessonPace.nextEffectiveLesson`)**: 정적 목록(`curricula/*.json`, 변경 금지)에 `Plan.custom_topics`를 `(insert_after_index ASC, added_at ASC, topic_id ASC)` 순으로 `clamp(insert_after_index + 1, 0, 현재 길이)`에 끼워 `0..n-1` 유효 목록을 조립한다. `insert_after_index`는 유효 목록에서 바로 앞 과의 위치(-1이면 맨 앞, `CustomTopicSchema`는 정수 ≥ -1)다.
- **한도와 초안 검증(`server/domain/coach/topicDraft.ts`)**: 활성 목록(`Plan` 문서)마다 최대 3개(`CUSTOM_TOPICS_MAX = MAX_CUSTOM_TOPICS = 3`). `propose_plan_change`의 `intent='add_topic'`만 사용하며 쓰기 도구는 없다. `validateTopicDraft`가 `title_en`(≤80 [제안치])·`goal_en`(≤200 [제안치])·`key_phrases_en`(1~5개 [제안치], 각 ≤80 [제안치])가 비지 않은 영어 전용 문자열인지 검사한다.
- **승인·되돌리기(`server/modules/plan/{approve, revert, coachChat}.ts`)**:
  - 제안·승인 모두 `shiftForInsert`로 삽입 자리 이후 기존 토픽을 `+1` 밀어 불변식(서로 다른 `insert_after_index`, 유효 위치 = `insert_after_index + 1`)을 지킨다. 승인 트랜잭션은 현재 `curIdx = min(raw, 유효 길이)`를 다시 계산하며 `raw > curIdx`일 때만 기준점을 `curIdx`·`completed_calls`로 재설정해 새 토픽이 다음 과가 되게 한다(`Progress` 쓰기 0건, `PLAN_ADD_TOPIC_FIELDS`).
  - 되돌리기는 `curIdx <= topicEffIdx`일 때만 허용하고 `shiftForRemove`로 그 토픽만 뺀다(지나간 토픽은 409 `STALE`, 「가장 최근 1건」 제약 없음, 기준점 불변, `PLAN_ADD_TOPIC_REVERT_FIELDS`). 채팅 `undo`는 최신 승인 변경(decided_at 기준)이 `add_topic`이면 `undo` 카드 또는 안내를 돌려주고, 비 `add_topic` 되돌리기(`pickUndoTarget`)는 `add_topic`을 후보에서 뺀다.
- **소비처·캐시·UI**: `live.ts`·`api/home.ts`·`callService.ts`(`loadInputs`·`buildFor`)가 유효 목록을 쓴다. `prepareCacheKey`는 이번 과 내용 해시(`lessonContentHash`)를 포함해 같은 자리 토픽 교체 시 캐시 재사용을 막는다. `Coach.tsx`는 `add_topic` 카드 미리보기(제목·목표·핵심 표현)와 추가 토픽 목록·되돌리기 버튼을 표시한다(`CoachState.custom_topics`, `PlanChangeView.topic`).
- **알려진 한계**: S5b-1 의도(`set_lesson`·`pull_forward`) 카드는 제안 순간 유효 목록 기준으로 과 번호를 계산하므로, 카드가 열린 동안 `add_topic`이 승인되거나 되돌려지면 같은 번호가 다른 과를 가리킬 수 있다(S5b-1 범위 제약상 미차단, 후속 후보: `custom_topics` 변경 시 `STALE`).
- **시험**: `tests/server/domain/effectiveLessons.test.ts`(수용 5·초안 검증·`nextEffectiveLesson`), `tests/server/coach/addTopic.test.ts`(수용 1~4·경합·완료 뒤 추가·자리 유지), `tests/server/coach/chat.test.ts`(수용 6·도구 4개·`add_topic` enum), `tests/server/call/prepareCache.test.ts`(내용 해시), `tests/emu/addTopicApprove.emu.test.ts`(`npm run test:emu`, 동시 승인·복기 경합).

## 22. 계정 삭제(API-06)와 쓰기 예산 실측 도구 (S6)

- **`POST /api/account/delete`**(`server/api/account.ts`, 인증 S·C, 본문 `{confirm:true}`만, 그 밖은 `400 VALIDATION_FAILED`·쓰기 0): ① `AccountModule` `closeAccount`(`server/modules/account/close.ts`)가 `status='disabled'`, `recording_consent_at=null`(동의 철회와 같은 모양이 되도록 `recording_consent_version=null`도)을 쓴다(쓰기 1건, `[보완 확정안]` #11). ② `MediaModule` `deleteAllUserMedia`(`server/modules/media/deleteAll.ts`)가 그 사용자 드라이브 파일을 지금 모두 영구 삭제한다. ③ 응답 `202 {status:'disabled', files_deleted, files_failed}`(`DeleteAccountResponse`). 삭제는 응답 전에 끝난다(요청 안 동기 처리).
- **잠금 먼저**: 계정을 먼저 닫으므로 드라이브가 실패해도 계정은 이미 `disabled`다. 닫힌 계정은 세션 발급(API-01)과 모든 `/api`가 `403 ACCOUNT_DISABLED`이고, 강의 잡 생성·발송·통화 시작도 `disabled`를 건너뛴다(기존 검사). 계정 문서와 텍스트 기록(전사·실수·강의 `script_text`)은 지우지 않는다.
- **지울 파일 찾기**(읽기만, 컬렉션 그룹 질의 없음): `system_state/drive.user_folders[uid]`의 강의·녹음 폴더 목록(휴지통·이름 규칙 밖·고아 파일 포함) + 강의 문서(`accounts/{uid}/lectures`)와 녹음 메타(`accounts/{uid}/calls/{id}/recording/main`)의 `drive_file_id`. 같은 파일은 한 번만(날짜가 아닌 강의 문서 ID는 파일만 지우고 메타는 둔다). 폴더째 없으면(404) 지울 것이 없는 것으로 본다. 사용자 폴더 자체와 `user_folders` 캐시는 남긴다.
- **파일마다**: 기존 `deleteDriveFile`(성공 감사 `delete` 1건, 404·휴지통도 성공) + 메타가 있으면 만료와 같은 정리(`clearExpiredMeta`: `drive_file_id`·`drive_path`·`expires_at` 비우기, 강의는 `playable=false`) 1건. 쓰기 = 1 + 파일 수 + 메타 있는 파일 수(정본 「파일삭제+1」).
- **드라이브 실패**: 파일 하나라도 못 지우거나 폴더 목록을 못 읽거나 대상 수집(Firestore 읽기) 자체가 실패하면 그 요청 안에서 바로 `DRIVE_DELETE_FAILED`를 올린다(사용자는 다시 부를 수 없으므로 3회 누적을 기다리지 않는다, 날짜·코드당 1건). detail은 `account_delete uid=<sha256 앞 8자> failed=<n> total=<n> reason=delete_failed|list_failed|collect_failed`뿐이다(PII 없음). 실패한 파일의 감사 fail 1건은 기존과 같고, 남은 파일 정리는 운영자 몫이다(강의·녹음 메타가 남은 파일은 14일 만료 `media/run`이 다시 잡는다).
- **같은 이메일 재가입**: 같은 Google 계정은 Firebase uid가 같아 닫힌 계정 문서에 걸리므로 세션·가입 모두 `403 ACCOUNT_DISABLED`다(닫힌 계정을 조용히 되살리지 않는다). 운영자가 Firebase Auth 사용자를 지워 새 uid가 생기면 같은 이메일로 새 빈 계정을 만들 수 있다(초대 문서는 남아 있다). 옛 계정 기록은 새 uid로 옮기지 않는다. 닫힌 `real` 계정도 `real` 상한(11)에 계속 센다.
- **쓰기 예산 실측 도구**(`spikes/s6/write-budget-report.ts`, EL 실행 `npx tsx spikes/s6/write-budget-report.ts <로그...>`): 요청 로그(`stage=request`)의 `fs_writes`·`fs_reads`를 KST 날짜 × 사용자(uid 해시 8자)로 모은다. `/internal/*` 잡 몫은 그날 활성 사용자 수로 똑같이 나눈 추정치를 더하고, 성공(2xx)한 재생성 요청 쓰기와 코치 승인 성공 1건당 2건을 허용분으로 뺀 뒤(채팅 안 빠른 승인은 로그로 가릴 수 없어 허용분에 넣지 않는다) 60 이하 `ok`·64 이하 `worst`·그 밖 `over`로 판정한다. 날짜 합계는 Spark 하루 쓰기 2만·읽기 5만과 비교한다. 종료 코드 0/1/2. 통화 WebSocket 안의 쓰기(전이·하트비트·종료)는 요청 계측 밖이라 수에 없고 그날 끝난 통화 수만 `WS 통화(계측 밖)` 열에 남긴다.
- **시험**: `tests/server/api/accountDelete.test.ts`(수용 1: 파일 0·`disabled`·이후 API 거부·세션 거부, 쓰기 8건, 400·401·403·404, 드라이브 실패·목록 실패·대상 수집 실패 경보와 잠금, 날짜 아닌 강의 문서 ID, 재가입 두 경우), `tests/spikes/s6/write-budget-report.test.ts`(수용 2: 고정 로그 `fixtures/request-log.jsonl` → 손계산 기대 표와 일치, 경계 60/61/64/65, 실패한 재생성·코치 승인 허용분 0, Spark 초과, 실제 앱 로그 형식).

## 23. 게시 진입점의 V2 화면 연결 (`server.ts`, `startPublishEntry`)

- **모드 선택**(기동 때 한 번): 화면 빌드 `publish/client/`(`index.html`과 `assets/`)가 있고 `prepareServer`(`server/index.ts`, 비밀 8개·인코더·드라이브 인증, listen 안 함)가 앱을 돌려주면 `v2`, 아니면 `notice`. `prepareServer`에는 끝내지 않는 `exit`를 넘기므로 드라이브·VAPID 비밀이 없어도 프로세스는 살아 있다. `notice`는 기존 `startSpikeServer({publicIndexPath})` 그대로다.
- **V2 모드 HTTP**: 원시 `http.Server`가 경로를 먼저 가른다. `/internal/spike*`는 스파이크 서버(listen 안 함, 시험 안내 index 없음)에 `request` 이벤트로 넘겨 `X-Internal-Secret` 검사를 그대로 받는다. 나머지는 `createPublishApp`: ① `express.static(publish/client)`(`/assets/*`는 `immutable` 1년, `sw.js`·manifest는 `no-cache`) ② `GET`·`HEAD`이고 `/api`·`/internal`·`/ws`가 아니며 확장자가 없는 경로는 화면 `index.html`(`no-store`) ③ 새 서버 앱(`/api/health`, `/api/*`, `/internal/*`) ④ 404. 없는 번들 파일(`/assets/x.js`)은 index로 덮지 않고 404다.
- **V2 모드 WS**: `/ws/call`은 새 서버 `attachCallWebSocket`(이벤트 중계용 `EventEmitter`에 붙임)으로, 그 밖의 업그레이드는 스파이크 서버로 넘긴다(echo·live relay는 비밀 필요, 모르는 경로 404).
- **화면 빌드 위치**: `dist/`는 gitignore이고 Vite는 devDependencies라 게시본(`npm start`만 도는 경우)에서 만들 수 없다. 그래서 `npm run build:client:publish`(출력 `publish/client/`)로 만든 빌드를 커밋하고, 실행 시점 빌드는 하지 않는다. `VITE_FIREBASE_*`는 빌드 때 번들에 들어간다. ESLint는 `publish/client/**`를 무시한다.
- **시험**: `tests/publish-entry.test.ts`(V2 모드 화면·SPA·assets·sw.js·manifest, `/api/health`·`/api/home` 401·`/ws/call` 403/401, 스파이크·`/internal/jobs` 비밀 없이 404, VAPID·드라이브 없음 → 시험 안내·`npm start` 무종료, 화면 빌드 없음 → 시험 안내, 커밋된 빌드의 참조 파일 존재).

## 24. 설정 화면 계정 삭제 UI (S6-2)

- **화면**: `client/src/pages/Settings.tsx`의 「계정 삭제」 버튼이 `DeleteAccountModal.tsx`(`role="dialog"`, `aria-modal`)를 연다. 상태는 `DeleteModalState`(`closed` → `confirm{error}` → `deleting`) 하나이고, 삭제 중에는 취소·Esc·확인이 모두 막힌다.
- **로직**(`client/src/pages/accountDelete.ts`, 화면과 분리한 순수 함수): `openDeleteModal`·`cancelDeleteModal`·`beginDelete`·`failDelete`(상태 전이), `deleteAccount({post, navigate})`가 `POST /api/account/delete`에 `DELETE_ACCOUNT_BODY={confirm:true}`를 한 번 보내고, 성공하면 `navigate('/login')`, 실패(`ApiRequestError`의 `messageKo` 또는 기본 문구)면 이동 없이 오류를 돌려준다. 호출은 `client/src/lib/api.ts`의 `api()`(CSRF 헤더 자동)를 쓰고, 이동은 자체 라우터 `navigate`를 쓴다(react-router-dom 없음).
- **서버**: 변경 없음(§22). 서버가 계정을 먼저 잠그므로, 삭제가 실패해도(`DRIVE_DELETE_FAILED`) 계정은 이미 닫혀 있고 이후 `/api`는 `403 ACCOUNT_DISABLED`다.
- **시험**: `tests/client/settingsDelete.test.tsx`(상태 전이, `react-dom/server`로 그린 모달 마크업, API 본문·경로·성공 시 `/login`·실패 시 이동 없음). DOM 라이브러리 없이 돌리도록 `vitest.config.ts`에 `esbuild.jsx='automatic'`을, `client/tsconfig.json`에 `tests/client/**/*.tsx`를 포함시켰다.
