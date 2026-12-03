# 원콜 V2 아키텍처 (처음 판, S1-1)

정본은 `docs/design/원콜V2_업무지시서_v2.0_Part1_§0-§3.md`(§1.4 금지 규칙·정적 가드, §2.2 디렉터리, §2.3 소유권)와 설계서 v1.8(§5 단일 쓰기 경로)이다. 이 문서는 S1-1 시점에 저장소에 실제로 있는 것과 앞으로 지킬 원칙을 요약한다. 충돌하면 정본이 이긴다.

## 1. 디렉터리

S1-1에서 만든 것은 굵게 표시했다. 나머지는 이후 단계에서 채운다(미리 만들지 않는다).

```text
/
├── server.ts                  # AIS 게시 진입점(`npm start`). S1-1에서 바꾸지 않는다
├── server/
│   ├── index.ts               # 새 서버 기동(`npm run serve:v2`, 기본 포트 8081): version 읽기 → 비밀 fail-closed 검사(실패 로그에도 version 포함) → listen → 부팅 로그
│   ├── app.ts                 # Express 앱 조립(현재 health 라우터만)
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
| `CallModule` (`modules/call`) | CallSession 통화 중 필드, WS 프록시, InstructionBuilder |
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
