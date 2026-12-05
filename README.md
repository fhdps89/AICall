# AICall-V2 (원콜 V2)

원콜 영어 전화 회화 앱의 제로베이스 재설계 저장소입니다. 핵심 루프는 "내 실수 → 다음 날 강의 → 통화에서 내 입으로 맞게 말할 때까지 반복"입니다.

> 2026-12-03 09:00 KST(t738s3659): 이 저장소 `fhdps89/AICall` `main`은 원콜 V2 코드(`AICall-V2` `03cfbf8`)를 담습니다. AIS는 다른 저장소로 재연결할 수 없어, 기존 앱이 이 저장소 `main`을 Pull합니다. 구 앱(v2.10.0) 롤백은 브랜치 `backup/v2.10.0-pre-v2-20261203`과 태그 `v2.10.0-final`(커밋 `b167296`)입니다. 정본 개발 저장소는 계속 `fhdps89/AICall-V2`입니다.

- 설계서: `docs/design/원콜_제로베이스_설계서_v1.8.md` (v1.6 찬식님 승인 2026-12-02 16:47 KST, v1.8은 찬식님 결정 TG 4512 반영)
- 업무지시서(정본): `docs/design/원콜V2_업무지시서_v2.0_Part1_§0-§3.md`, `..._Part2_§4_S0-1-S3-3.md`, `..._Part3_§4_S4-1-S7_§5-§6.md` (코딩 모델용 단계별 지시서. `원콜V2_업무지시서_v1.1.md`는 구버전 참고용)
- 현재 상태와 결정 요약: `PROJECT_CONTEXT.md`
- 변경 이력: `docs/history/changelog.md`

현행 라이브 주소는 https://aicall.ai.studio/ 입니다. 찬식님 결정(t735s3634, t738s3659)으로 V2 시험 서버는 이 주소의 기존 AIS 앱에 올리며, 앱은 `fhdps89/AICall` `main`을 Pull합니다. 올리면 지금 사용자 앱은 내려갑니다. 코드 작성은 S1부터 S7까지 Engineering Lead(Grok Bot)가 직접 합니다(t738s3640). 검증은 기존 게이트(Neon medium 1차, Claude CLI Opus 5.5 medium 2차)를 따릅니다.

비밀 값은 이 저장소에 넣지 않습니다. 필요한 이름 목록은 설계서 §16에 있고, 값은 찬식님이 AI Studio에 직접 입력합니다.

## AIS 게시 진입점

이 저장소의 게시 진입점은 루트 `server.ts`와 `npm start`(`tsx server.ts`)다. `tsx`는 dependencies에 둔다. 진입점은 기동 때 두 모드 가운데 하나를 고른다(`el/publish-v2-client`, Draft PR, 아직 게시 안 함).

- **V2 모드**: 게시용 화면 빌드 `publish/client/`(저장소에 커밋)가 있고 새 서버 기동 검사(`REQUIRED_SECRETS_V2_STARTUP` 8개, 녹음 인코더, 드라이브 인증 `about.get`)를 통과하면, 한 포트에서 화면(`/`, `/login`, `/call`, `/lecture/:date` 등 SPA 경로는 화면 `index.html`, `/assets/*`·`/sw.js`·`/manifest.webmanifest`는 파일), 새 서버 `/api/*`·`/ws/call`·`/internal/*`(비밀 필요), 스파이크 `/internal/spike/*`(비밀 필요)를 함께 낸다.
- **시험 안내 모드**: 화면 빌드가 없거나 새 서버 기동 검사에 실패하면(예: VAPID·드라이브 비밀 없음) 끝내지 않고 지금까지처럼 `GET /`·`GET /index.html`에 시험 안내 페이지만 내고 스파이크 경로만 비밀로 받는다. 이유는 `publish_boot` 로그의 `reason`(`client_build_missing`·`v2_startup_failed`)과 새 서버 `boot` 로그의 빠진 비밀 이름으로 남는다. `FIREBASE_SERVICE_ACCOUNT_JSON`·`ONCALL_V2_INTERNAL_SECRET`이 없으면 S0-1 때처럼 종료 코드 1이다.

화면 빌드는 `dist/`가 gitignore이고 Vite가 devDependencies라서 게시본에서 만들 수 없다. 그래서 `npm run build:client:publish`로 `publish/client/`에 만들어 커밋한다(실행 시점에 빌드하지 않는다). Firebase 웹 설정(`VITE_FIREBASE_API_KEY`·`VITE_FIREBASE_AUTH_DOMAIN`·`VITE_FIREBASE_PROJECT_ID`·`VITE_FIREBASE_APP_ID`)은 빌드 때 번들에 들어가므로, 웹 앱을 만든 뒤 그 값을 환경에 두고 `npm run build:client:publish`를 다시 돌려 커밋해야 로그인 버튼이 켜진다. 2026-12-05 현재 `aicall-v2` 웹 앱은 `aicall-v2-web`이고 커밋된 `publish/client/`에는 그 설정이 들어 있다(로그인 버튼 켜짐). 다시 빌드할 때 4개 값을 빼먹으면 번들의 설정이 빈 값이 되어 로그인이 꺼지니(`tests/client/loginConfig.test.tsx`가 커밋된 번들의 값 유무를 확인한다), 값은 `aicall-v2` 웹 앱 설정(또는 서비스 계정으로 Firebase Management API `webApps/{appId}/config`)에서 가져와 같은 셸에서 환경 변수로 준다. Google 로그인 팝업은 Firebase Auth 「승인된 도메인」에 `aicall.ai.studio`가 있어야 한다. `client/` 코드를 바꾼 PR도 같은 명령으로 `publish/client/`를 갱신한다. 로컬에서 같은 진입점을 쓰려면:

```bash
npm install
npm start
```

포트는 `PORT`(기본 8080)입니다.

## S0-1 스파이크 실행법

1. 의존성 설치 및 검증·빌드:
   ```bash
   npm install
   npm run typecheck
   npm test
   npm run lint
   npm run build
   ```
   `npm run build`는 서버(`tsc -p tsconfig.build.json`)만 빌드합니다. 클라이언트 도구(Vite, React)가 없어도 됩니다.
2. 필요한 비밀 이름(값은 실행 환경 또는 AIS Secrets에 주입, 저장소 기록 금지):
   - 필수(기동 검사): `FIREBASE_SERVICE_ACCOUNT_JSON`, `ONCALL_V2_INTERNAL_SECRET`, `ONCALL_V2_DRIVE_CLIENT_ID`, `ONCALL_V2_DRIVE_CLIENT_SECRET`, `ONCALL_V2_DRIVE_REFRESH_TOKEN`(드라이브 3개는 S1-4부터 새 서버 기동에 필수)
   - 모델·Live 스파이크용: `ONCALL_V2_GEMINI_API_KEY`(우선), 없으면 `GEMINI_API_KEY`(예약 이름은 게시 서버에 안 들어갈 수 있음), 그다음 AIS 관례 이름 `API_KEY`·`GOOGLE_API_KEY`·`GOOGLE_GENAI_API_KEY`
   - 서버 Gemini 클라이언트는 `server/lib/genai.ts`의 `createServerGoogleGenAI`를 쓴다(AIS Update app 표지, User-Agent `aistudio-build`). 호출부가 `resolveGeminiApiKey()` 결과를 넘긴다.
   - 클라이언트 SDK 쓰기 확인용(`client-sdk-write.ts`): 환경 변수 없이 Firebase 웹 설정 JSON 파일 경로를 첫 인자로 준다(`FIREBASE_PROJECT_ID` 등은 V2에서 필요 없고 코드가 읽지 않는다)
   - WS 유지 측정용(`ws-hold-client.ts`): `SPIKE_WS_URL`, `ONCALL_V2_INTERNAL_SECRET`
3. 스파이크 서버 실행:
   ```bash
   npm run spike:s0-1
   ```
4. 세부 측정 절차와 EL 결과표 양식은 [spikes/s0-1/README.md](spikes/s0-1/README.md)를 따릅니다.

## S0-2 드라이브 스파이크 실행법

1. 필요한 비밀 이름(값은 실행 환경 또는 AIS Secrets에 주입, 저장소 기록 금지):
   - 필수(3개 모두 설정 시 `/internal/spike/drive/*` 경로 활성화): `ONCALL_V2_DRIVE_CLIENT_ID`, `ONCALL_V2_DRIVE_CLIENT_SECRET`, `ONCALL_V2_DRIVE_REFRESH_TOKEN`
   - 선택(기존 수동 `lectures` 폴더 접근 확인용): `ONCALL_V2_DRIVE_FOLDER_ID`
2. 위 S0-1 스파이크 서버(`npm run spike:s0-1`)를 기동하면 드라이브 스파이크 경로(`probe-existing`, `roundtrip`, `quota`, `stream-test`)가 함께 올라갑니다.
3. 세부 호출 명령과 EL 결과표 양식은 [spikes/s0-2/README.md](spikes/s0-2/README.md)를 따릅니다.

## S0-3 통화·복기 스파이크 실행법

1. 필요한 비밀 이름(값은 실행 환경 또는 AIS Secrets에 주입, 저장소 기록 금지):
   - V2 Gemini 키: `ONCALL_V2_GEMINI_API_KEY`(우선), 없으면 `GEMINI_API_KEY`, 그다음 `API_KEY`·`GOOGLE_API_KEY`·`GOOGLE_GENAI_API_KEY` (하나라도 설정되면 `/internal/spike/live` WS 중계 및 `/internal/spike/live/report` 활성화, 모두 없으면 미등록)
   - 내부 인증 비밀: `ONCALL_V2_INTERNAL_SECRET`
2. 15분 Live 통화 중계 및 스트리밍 클라이언트:
   - 스파이크 서버(`npm run spike:s0-1`) 기동 후 `spikes/s0-3/stream-client.ts`로 16kHz 16-bit mono PCM을 20ms 프레임으로 전송하고, `GET /internal/spike/live/report`로 `goAway` 재개·`promptTokenCount`·텍스트 턴 주입 결과를 확인합니다.
   - 연결당 약 300초 컷 환경에서는 클라이언트가 240초에 선제 재연결한다(spikes/s0-3/README.md 참조).
3. 골든셋 VERBATIM 복기 CSV 생성:
   - `spikes/golden/`에만 골든셋 오디오와 선택적 `<call_id>.turns.json` sidecar를 두고(커밋 금지, 완료 후 삭제) `npx tsx spikes/s0-3/golden-run.ts`를 실행합니다.
4. 세부 절차와 EL 결과표 양식은 [spikes/s0-3/README.md](spikes/s0-3/README.md)를 따릅니다.

## S1-1 골격 실행·검증

게시 진입점은 위 「AIS 게시 진입점」 그대로 루트 `server.ts`와 `npm start`입니다. 아래 `npm run serve:v2`는 새 서버만 따로 띄우는 로컬 방법이고, 게시 진입점은 V2 모드에서 같은 새 서버 앱(`prepareServer`)을 화면과 함께 묶습니다.

1. 검증 명령(타입 검사, 테스트, 서버·클라이언트 빌드, 빌드 결과 import 기동 스모크):
   ```bash
   npm run typecheck && npm test && npm run build && npm run build:client && npm run smoke
   ```
   `npm run lint`도 같이 돌립니다. 정적 아키텍처 가드 7종은 `tests/server/architecture.test.ts`(`npm test`에 포함)입니다.
2. 새 서버 로컬 실행(기본 포트 8081, `PORT`로 바꿈. 게시 진입점의 8080과 겹치지 않게 함):
   ```bash
   npm run serve:v2
   ```
   기동 전에 필수 비밀 이름(`FIREBASE_SERVICE_ACCOUNT_JSON`, `ONCALL_V2_INTERNAL_SECRET`, 그리고 S1-4부터 드라이브 3개 `ONCALL_V2_DRIVE_CLIENT_ID`·`ONCALL_V2_DRIVE_CLIENT_SECRET`·`ONCALL_V2_DRIVE_REFRESH_TOKEN`)이 환경에 있어야 하며, 없으면 이름만 로그에 남기고 종료합니다. 이 드라이브 비밀 검사는 새 서버(`npm run serve:v2`)에만 있고, 게시 진입점(루트 `server.ts`, `npm start`)은 그대로입니다.
3. 상태 확인: `GET /api/health` → `{ "ok": true, "status": "ok", "version": "<version.txt 값, 없으면 unknown>" }`
4. 클라이언트(Vite + React 빈 앱)는 `npm run build:client`(`vite build --config client/vite.config.ts`)가 `dist/client/`에 만듭니다. `npm run build`에는 포함되지 않습니다. react, react-dom은 Vite가 번들하므로 devDependencies에 둡니다. 루트 `index.html`(시험 안내 페이지)과는 별개입니다.
5. CI(`.github/workflows/ci.yml`): PR과 `main` push에서 `typecheck`·`lint`·`test`·`build`·`build:client`·`smoke`를 돌리고(ffmpeg 설치 포함), `main` push에서 `verify`가 통과하면 방금 머지된 커밋(머지 커밋)의 해시 7자리를 `version.txt`에 써서 `[skip ci]`로 자동 커밋합니다(`version` 잡은 `needs: verify`, 동시 실행은 `concurrency: version-txt`로 직렬화). `main`이 브랜치 보호 상태면 이 push에는 우회 권한이 필요하며, 이 자동 커밋은 S1 묶음 머지 뒤에 확인합니다.
6. 구조와 원칙은 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), 저장소·Firebase 분리 결정은 [ADR-006](docs/adr/ADR-006-새-저장소-및-별도-Firebase-프로젝트-운영.md)를 봅니다.
7. 규칙 테스트(S1-2): `npm run test:rules`는 `firebase-tools@15`로 Firestore 에뮬레이터(포트 8085, 프로젝트 ID `demo-onecall-rules`)를 띄워 `tests/rules/firestore.rules.test.ts`를 돌립니다. Java가 필요하고, 실제 Firebase 프로젝트에는 연결·게시하지 않습니다. `npm test`는 이 파일을 제외합니다(에뮬레이터 없이 돌려도 실패하지 않음).

## S1-3 로그인·가입 로컬 시험

새 서버(`npm run serve:v2`)에만 붙는 기능이다. 게시 진입점(루트 `server.ts`, `npm start`)은 그대로이고 이 라우트가 없다. 자동 테스트는 모의 인증만 쓰고 네트워크를 타지 않는다(`npm test`).

1. 서버 환경 변수(이름만, 값은 저장소에 두지 않는다):
   - 필수(기동 검사): `FIREBASE_SERVICE_ACCOUNT_JSON`, `ONCALL_V2_INTERNAL_SECRET`, 그리고 S1-4부터 드라이브 3개 `ONCALL_V2_DRIVE_CLIENT_ID`·`ONCALL_V2_DRIVE_CLIENT_SECRET`·`ONCALL_V2_DRIVE_REFRESH_TOKEN`(새 서버 `serve:v2`만)
   - 선택: `ONCALL_V2_ALLOWED_ORIGINS` — 상태를 바꾸는 모든 `/api` 요청(로그인 포함)이 받는 Origin 목록(쉼표 구분, 비밀 아님, `Origin`이 없거나 목록에 없으면 `403`). 없으면 `https://aicall.ai.studio`(현재 라이브 AI Studio 주소, 위 PROJECT_CONTEXT·이 README 기록). 로컬 시험에는 클라이언트 개발 서버 주소(예: `http://localhost:5173`)를 넣는다.
   - 서비스 계정 JSON 형식 오류는 기동이 아니라 첫 인증·DB 요청에서 드러난다(Firebase를 처음 쓸 때 초기화).
2. 클라이언트 환경 변수(Vite, 빌드 때 번들에 들어간다. Firebase 웹 설정은 비밀이 아니지만 값은 저장소에 넣지 않는다):
   - `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_APP_ID` (`aicall-v2` 웹 앱 설정에서 가져온다)
   - 비어 있으면 로그인 화면이 빠진 이름을 알려 주고 로그인 버튼이 꺼진다.
3. 실행:
   ```bash
   ONCALL_V2_ALLOWED_ORIGINS=http://localhost:5173 npm run serve:v2   # API, 8081
   npx vite --config client/vite.config.ts                             # 화면, 5173 (/api를 8081로 넘김)
   ```
   `http://localhost:5173`에서 로그인하면 된다. 통화(S2-2)의 WebSocket `/ws/call`도 개발 서버가 8081로 넘기며, 로그인한 같은 `Origin`(`ONCALL_V2_ALLOWED_ORIGINS`)이어야 업그레이드가 통과한다. 통화에는 동의가 필요하고, 홈의 통화 시작·남은 시간(`usage_remaining_sec`)은 하루 상한(`real` 600초, `test` 1800초)을 따른다. 시험은 모의 엔진만 쓰며 실제 Gemini를 부르지 않는다. 쿠키(`__Host-onecall_session`, `__Host-csrf_token`)는 `Secure`라서 `localhost`가 아닌 `http` 주소에서는 저장되지 않고, `localhost`에서도 Chrome·Firefox만 받는다(Safari는 거부).
4. 초대와 테스트 계정(운영자가 내부 API로 한다):
   ```bash
   curl -X POST http://localhost:8081/internal/beta-invites -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"email":"초대할 주소"}'
   curl -X POST http://localhost:8081/internal/test-accounts -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET" -H "Content-Type: application/json" -d '{"email":"테스트용 구글 계정"}'
   ```
   비밀이 틀리면(본문이 깨진 JSON이어도) `404`다. test 계정에는 전용 테스트 구글 계정만 쓴다. 초대 명단에 있는 이메일로는 만들 수 없고(`409`), 반대로 test 계정이 있는 이메일은 초대할 수 없다(`409`). 초대받지 않은 계정은 가입(`POST /api/account`)에서 `403 NOT_INVITED`가 된다.
5. 아직 확정·실행되지 않은 것: `aicall-v2` Authentication의 Google 로그인 사용 설정과 초대할 이메일 등록(찬식님·EL 조치), `CONSENT_VERSION`은 `2026-12-02`(`shared/consent.ts`, `server/config/consent.ts`가 다시 내보냄).

## S1-4 미디어 모듈 로컬 시험

새 서버(`npm run serve:v2`)의 내부 작업 `POST /internal/jobs/media/run`이 만료된 드라이브 파일을 영구 삭제한다. 게시 진입점은 그대로다. 자동 테스트는 모의 드라이브만 쓴다(`npm test`).

- 선택: `ONCALL_V2_DRIVE_FOLDER_ID` — `system_state/drive`에 루트가 없을 때만 루트 `원콜V2`의 시작값으로 한 번 쓴다. 없으면 루트 폴더를 이름으로 찾거나 만든다.
- 이미 정한 값: `DRIVE_VERIFY_SHA256_MODE='required'`, `ORPHAN_ALERT_CODE=null`(로그+감사만).

## S2-1 어댑터·지시서

Live 엔진 어댑터와 `InstructionBuilder`다. 게시 진입점(루트 `server.ts`, `index.html`, `npm start`)은 바꾸지 않는다. 자동 테스트는 모의·가짜 SDK만 쓴다(`npm test`).

지시서 질문 실호출(수용 기준 7)은 한 번만 실행한다.

```
npx tsx spikes/s2-1/instruction-question.ts
```

키는 `ONCALL_V2_GEMINI_API_KEY`를 먼저 보고, 없으면 `GEMINI_API_KEY`를 쓴다. 결과는 한 줄이다.

`gemini-4-live`는 Live 통화에만 쓰고, `countTokens`는 지원하지 않는다. 지시서 토큰 수는 `COUNT_TOKENS_MODEL_ID`(`gemini-3.8-flash`)의 countTokens로 센다. 오프라인 토큰 추정은 쓰지 않는다.

Live 연결은 setup이 끝나기 전에 소켓이 닫히거나 15초(`[제안치]`, `LIVE_CONNECT_TIMEOUT_MS`)가 지나면 실패로 끝난다. SDK `live.connect` 자체는 그때 reject하지 않는다.

## S3-1 통화 종료 처리 로컬 시험

통화가 끝나면 병합·녹음(192k mp3)·STT·복기가 이어집니다(`docs/ARCHITECTURE.md` §11). 게시 진입점(루트 `server.ts`, `index.html`, `npm start`)은 바꾸지 않았습니다.

- 필요: `ffmpeg`(libmp3lame)나 의존성 `@breezystack/lamejs` 중 하나(없으면 `npm run serve:v2`가 기동을 거부합니다). 자동 시험의 mp3 형식 확인은 `ffprobe`도 씁니다. 경로는 `FFMPEG_PATH`로 지정할 수 있습니다.
- 임시 파일: 통화마다 `/tmp/onecall-pcm/{call_id}/`(녹음 검증과 복기가 모두 끝나면 지워집니다).
- 새 API: `POST /api/calls/:id/end`, `POST /api/calls/:id/chunks`, `GET /api/calls/:id`, `GET /api/calls/:id/recording`. 내부 작업 `reviews/run`·`media/run`이 지연된 복기·녹음 재시도·14일 만료를 맡습니다.
- 시험은 모의 드라이브·모의 STT·모의 Live만 쓰며 실제 Gemini·드라이브를 부르지 않습니다(`npm test`).

## S3-2 복기·숙달 로컬 시험

통화 복기가 실수 판정·졸업 검증·진도를 한 트랜잭션으로 씁니다(`docs/ARCHITECTURE.md` §12, `docs/adr/ADR-003-…`). 복기 프롬프트 `prompts/review.md`는 초안 프롬프트로 구현했고, 골든셋 10건 육안 승인은 V2 실통화 뒤에 합니다.

- 새 API: `GET /api/mistakes?status=`, `PATCH /api/mistakes/:id`(`natural_phrase`·`reason_ko`), `POST /api/mistakes/:id/dismiss`, `GET /api/mistakes/export`, `GET /api/asked-phrases`.
- 새 화면: `/mistakes`(실수 목록·고치기·제외·내보내기), `/asked-phrases`(물어본 표현), `/calls/:id`(통화 상세·녹음).
- `npm test`는 모의 LLM만 씁니다. Firestore 에뮬레이터 동시성 시험은 `npm run test:emu`(Java 11+ 필요, `firebase-tools@15`를 `npx`로 받습니다, 프로젝트 `demo-onecall-emu`).

## S3-3 지표

`GET /api/metrics?from=&to=`(KST 날짜, 기본은 오늘까지 7일)가 원천 문서만 읽어 지표 10행을 돌려줍니다. 화면은 `/metrics`입니다. 산식은 `docs/ARCHITECTURE.md` §13에 있습니다.

- 선택: `ONCALL_V2_METRICS_ADMIN_EMAILS` — 지표를 볼 수 있는 Google 계정 이메일(쉼표 구분). 없거나 목록에 없는 이메일이면 `403`입니다. 기동 검사에는 들어가지 않습니다.
- real 계정 기록만 셉니다. test 계정 통화·실수·비용은 반영되지 않습니다. 분모가 0인 지표는 `value: null`(화면은 「—」)입니다.
- 아침 강의 열람률은 S5-1에서 더합니다.

## S4-1 강의 엔진

아침 강의 잡이 `script → quiz → tts → ready`로 돕니다(`docs/ARCHITECTURE.md` §14). 프롬프트 `prompts/lecture_script.md`·`prompts/lecture_quiz.md`는 초안이고 육안 승인은 V2 실통화 뒤에 합니다.

- 새 API: `POST /internal/jobs/lectures/run` `{}`(`X-Internal-Secret`, 04:00 KST 이후 그날 잡 생성 + 240초 안 실행 → `{remaining, processed}`), `POST /api/lectures/:date/regenerate` `{confirm:true}`(오늘만, 240초 안 끝나면 `200 {status:'ready'}`, 아니면 `202 {status:'generating'}`, 동기 실행이 실패로 끝나면 `503 INTERNAL`).
- 로컬 mp3는 업로드 전까지 `/tmp/onecall-lecture/`에 둡니다. mp3 인코딩은 통화 녹음과 같은 ffmpeg → lamejs 순서이고, 둘 다 없으면 서버가 기동하지 않습니다.
- `npm test`는 모의 TTS·모의 LLM만 씁니다(네트워크 없음). ffprobe가 있어야 44.1kHz·192k 확인 시험이 돕니다.
- `lectures/run`을 부르는 박스 폴러 코드는 S4-2에서 `ops/`에 들어왔지만 루틴은 아직 등록하지 않았습니다. 웹 푸시는 S5-1(아래), 강의 페이지·재생은 S4-3(아래)입니다.

## S4-2 내부 잡·폴러·감시

서버 내부 잡과 박스 운영 코드(`ops/`)입니다. 구조는 `docs/ARCHITECTURE.md` §15, 결정 이유는 ADR-004입니다.

- 새 API(모두 `X-Internal-Secret`, 없거나 틀리면 404): `POST /internal/jobs/lectures/preflight` `{date?}` → `{remaining, processed, failed}`, `GET /internal/status?date=&kind=` → `InternalStatus`(쓰기 0건), `GET /internal/alerts?since=` → `{alerts}`(쓰기 0건).
- `/internal/jobs/*`는 호출마다 `system_state/main.last_internal_run_at`을 갱신하고, 유지보수 모드면 `503 MAINTENANCE`입니다.
- 박스 폴러 `ops/poller/run.py`와 독립 감시 `ops/watcher/run.py`는 박스 루틴이 10분마다 한 번씩 실행하는 프로그램입니다. 루틴은 이 저장소에서 등록하지 않습니다(S4 묶음 머지 뒤 EL이 병행 추가). 설정·실행법은 `ops/README.md`.
- 시험 명령:

```bash
npm run typecheck && npm test && python3 -m unittest discover -s ops/tests
```

## S4-3 강의 페이지·재생

강의 페이지 `/lecture/:date`와 재생 프록시입니다. 구조는 `docs/ARCHITECTURE.md` §16입니다.

- 새 API(세션 쿠키, 쓰기 요청은 CSRF): `GET /api/lectures/:date` → `{status, playable, script_text?, quiz_items, version_no}`(쓰기 0, 생성 시작 없음), `GET /api/lectures/:date/audio`(Range 206, 없으면 200 전체, `Cache-Control: private, no-store`, 드라이브 장애 503), `POST /api/lectures/:date/{open,play,complete,download}` `{}` → 204(첫 시각만 기록).
- 브라우저에는 드라이브 주소·파일 ID·토큰을 내려 주지 않습니다. 재생·다운로드는 모두 서버 프록시를 거칩니다.
- 시험 명령:

```bash
npm run typecheck && npm run lint && npm test
```

## S5-1 웹 푸시 발송·07:15 경보·열람률

강의가 준비된 날 아침에 표준 Web Push(VAPID)로 알림을 한 번 보냅니다. 구조는 `docs/ARCHITECTURE.md` §17입니다.

- 새 서버(`npm run serve:v2`)는 `ONCALL_V2_VAPID_PUBLIC_KEY`·`ONCALL_V2_VAPID_PRIVATE_KEY`·`ONCALL_V2_VAPID_SUBJECT`가 하나라도 없으면 기동하지 않습니다(이름만 로그). 게시 진입점(`npm start`, 루트 `server.ts`)은 영향이 없습니다. 키는 AIS Secrets에 찬식님이 넣습니다.
- 새 API(세션 쿠키, 쓰기 요청은 CSRF): `POST /api/push/subscribe` `{endpoint, keys:{p256dh, auth}, ua}` → 204, `POST /api/push/unsubscribe` `{endpoint}` → 204, `GET /api/push/vapid-public-key` → `{public_key}`.
- 내부 API: `POST /internal/jobs/deliveries/run` `{}`(`X-Internal-Secret`) → `{remaining, processed, sent, skipped}`. 07:00부터 12:00 정각 점검까지만 보냅니다. 폴러는 설정 `deliveries_enabled=true`일 때만 부릅니다(VAPID 입력·배포 뒤에 켭니다).
- 아이폰은 iOS 16.4 이상에서 사파리 「홈 화면에 추가」로 연 앱에서만 알림을 받습니다. 온보딩에 안내가 있고, 알림 켜기·끄기는 설정 화면에 있습니다.
- 「알림 켜기」가 켜지지 않으면(허용 창을 닫음·차단·브라우저 알림 서비스 연결 실패·서버 오류·시간 초과) 설정 화면에 이유와 다시 시도하는 방법이 문구로 나옵니다.
- `npm test`는 모의 PushSender만 씁니다(실제 푸시 서비스로 보내지 않음).

```bash
npm run typecheck && npm test && python3 -m unittest discover -s ops/tests
```

## S5-3 비용 가드: 하루 상한·원가·일일 요약

real·test 계정을 따로 세는 하루 상한과 원가 경보입니다. 구조는 `docs/ARCHITECTURE.md` §18입니다.

- 하루 상한(§6.3): 통화 10분(real)·30분(test), 통화 시작 8회, 강의 생성 2회(real)·5회(test), TTS 성공 1,200초(real)·3,000초(test), TTS 실패 합성 600초, 코치 40건. 넘으면 `429` `CAP_CALL_SEC`·`CAP_CALL_STARTS`·`CAP_LECTURE`·`CAP_TTS`·`CAP_COACH`. 서버 쪽 이상으로 끊긴 통화 시간은 10분에서 빠집니다.
- 개인 상한 429는 운영 경보를 만들지 않고 그날 `usage_daily.cap_429_count`에 건수만 남깁니다.
- real 전체 하루 원가가 $25를 넘으면 `reviews/run`이 `ops_alerts/{date}_COST_CAP`를 하루 한 건 만듭니다. 막지는 않습니다.
- 내부 API: `GET /internal/summary?date=&kind=`(`X-Internal-Secret`, 쓰기 0) → `{date, kind, calls, cap_429_count, no_subscription_count, retrieval_missed_count, cost_usd}`. 기본은 real입니다. 요약을 언제 어디로 보낼지는 아직 정하지 않았습니다(§3.6 #15).

```bash
npm run typecheck && npm test && python3 -m unittest discover -s ops/tests
```

## S5-2 빠른 시작: prepare 지시서 캐시·마이크 8초 안내·첫 음성 계측

통화 버튼부터 첫 AI 음성까지를 줄이는 단계입니다. 구조는 `docs/ARCHITECTURE.md` §19입니다.

- `POST /api/calls/prepare`(API-09, 본문 `{}`) → `{instruction_tokens, cache_key}`. 홈이 서버 확인 뒤 부르고, 지시서를 서버 메모리에 10분 둡니다(Firestore 쓰기 0). 동의가 없으면 403, 하루 상한이면 429입니다.
- 통화 시작(`POST /api/calls`) 때 계획 기준점·과 속도·완료 통화 수·인출 대상·목록이 prepare 뒤 바뀌었으면 캐시를 버리고 새로 조립합니다.
- 홈 통화 버튼은 홈 응답과 prepare 결과가 오기 전에는 눌리지 않습니다. 마이크 권한이 8초 안에 허용되지 않으면 통화 화면에 안내가 뜹니다.
- 통화 문서의 `t_first_audio_ms`(통화 발급부터 첫 AI 음성까지 ms)는 모든 통화에 기록됩니다. 3초 목표 대조는 실기기 실측으로 따로 합니다.

```bash
npm run typecheck && npm test
```

## S5b-1 LLM 강의 코치: 승인 기반 계획 변경

코치가 진도 조정을 제안하고, 사용자가 한 번 눌러 승인할 때만 계획(Plan)이 바뀌는 단계입니다. 구조는 `docs/ARCHITECTURE.md` §20, 결정은 `docs/adr/ADR-008-LLM-강의-코치-승인-기반-계획-분리.md`입니다.

- 화면 `/coach`(홈의 「코치」 링크): "2과 당겨줘", "통화당 2과로 바꿔줘", "5과로 가줘", "오늘은 미뤄줘", "되돌려"처럼 말하면 카드가 뜹니다. [승인] 또는 10분 안에 「응」으로 적용하고, [거절]로 닫습니다.
- API: `POST /api/coach/chat`, `POST /api/coach/changes/:id/{approve,reject,revert}`, `DELETE /api/coach/memory/:id`, `GET /api/coach/state`.
- 코치는 하루 40건까지입니다([제안치], 초과 429 `CAP_COACH`). 원가는 `usage_daily.coach_cost_usd`에 쌓입니다.
- 수업 목록 바꾸기는 설정 화면에서만 합니다. 구글 캘린더 「영어 코치」 일정은 코치가 바꾸지 않습니다.
- 「…기억해 줘」라고 말한 내용만 코치가 기억하고, 코치 화면에서 지울 수 있습니다.
- 내부 레벨(A2~B2)은 코치 답의 톤을 맞추는 참고값이라 저장하거나 화면에 보여 주지 않습니다.

```bash
npm run typecheck && npm test
```

## S5b-2 코치 토픽 추가(`add_topic`)

코치가 목록에 없는 새 영어 주제를 카드로 제안하고, 사용자가 승인하면 활성 목록의 바로 다음 과로 끼워 넣는 단계입니다. 구조는 `docs/ARCHITECTURE.md` §21, 결정은 `docs/adr/ADR-009-코치-토픽-추가-사용자별-과.md`입니다.

- "레스토랑 예약 토픽 추가해줘"처럼 요청하면 `propose_plan_change(intent='add_topic')`가 영어 제목·목표·핵심 표현(1~5개) 미리보기 카드를 만듭니다. 승인 전에는 계획이 바뀌지 않습니다.
- 활성 목록(`Plan`)마다 최대 3개까지 추가할 수 있습니다(`us_travel`과 `opic`은 따로 셉니다).
- 승인된 토픽은 정적 커리큘럼을 고치지 않고 유효 목록 계산(`effectiveLessons`·`nextEffectiveLesson`)으로 홈·코치·통화 지시서에 바로 반영됩니다. 아직 지나지 않은 토픽만 되돌릴 수 있습니다.

```bash
npm run typecheck && npm test && npm run lint && npm run build && npm run build:client && npm run smoke
```

## S6 계정 삭제 API와 쓰기 예산 실측 도구

구 통화·복습을 옮기지 않은 빈 상태로 새 앱을 검증하는 단계에서, 코드로 끝나는 두 가지를 담았습니다. 구조는 `docs/ARCHITECTURE.md` §22입니다.

- `POST /api/account/delete`(`{confirm:true}`)는 계정을 먼저 `disabled`로 잠그고(녹음 동의도 비움) 그 사용자의 드라이브 파일(강의·녹음·고아 파일)을 모두 영구 삭제한 뒤 `202 {status, files_deleted, files_failed}`를 돌려줍니다. 이후 모든 API와 새 로그인은 `403 ACCOUNT_DISABLED`입니다. 드라이브가 실패하면 `DRIVE_DELETE_FAILED` 경보가 바로 올라가고 계정은 그대로 잠겨 있습니다.
- `spikes/s6/write-budget-report.ts`는 서버 요청 로그를 1인 1일 쓰기·읽기 표로 모아 설계서 §3 예산(표준 60건·최악 64건, Spark 하루 한도)과 대조합니다.

```bash
npx tsx spikes/s6/write-budget-report.ts server-logs.jsonl   # 종료 코드 0 = 예산 안, 1 = 넘음, 2 = 입력 오류
npm run typecheck && npm test && npm run lint && npm run build && npm run build:client && npm run smoke
```

빈 시작 실측·목록 분리 확인·쓰기 실측 표·동의 문구 승인(수용 3~6)은 EL·찬식님 실사용 확인 항목이라 이 코드에 들어 있지 않습니다.

### 설정 화면 계정 삭제(S6-2)

설정 화면 맨 아래 「계정 삭제」 버튼을 누르면 확인 모달이 열립니다. 취소(또는 Esc)로 닫을 수 있고, 「계정 삭제」를 누르면 `POST /api/account/delete`에 `{confirm:true}`를 보내 성공하면 `/login`으로 이동합니다. 실패하면 이동하지 않고 오류 문구를 모달에 보여 줍니다. 삭제 요청 중에는 모달을 닫을 수 없습니다. 이 화면은 PR #117의 게시 진입점이 `publish/client/`를 낼 때 같이 나갑니다(로그인은 Firebase 웹 앱을 만든 뒤 `VITE_FIREBASE_*`로 다시 빌드해야 켜집니다).

