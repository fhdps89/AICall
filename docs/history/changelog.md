# 변경 이력

## 2026-12-02 KST
- 저장소 생성(private, 자동 README). 찬식님 앱 카드 직접 승인 16:47 KST.
- 설계서 v1.6 사본, `PROJECT_CONTEXT.md`, `README.md` 추가(Draft PR).
- 설계서 사본을 v1.6 → v1.8로 교체(v1.7 Claude CLI 검토 반영, v1.8 찬식님 결정 TG 4512 11건 반영). 업무지시서 v1.1 추가. `PROJECT_CONTEXT.md`·`README.md` 갱신(Draft PR #1).
- 2026-12-02 S0-1: 프로젝트 골격(`package.json`, `tsconfig.json`, `eslint.config.js`, `.gitignore`, `firestore.rules`)과 fail-closed 비밀 검사(`env.ts`), 상수 시간 비교(`safeSecretEqual`), `Clock` 인터페이스 추가.
- 2026-12-02 S0-1: 플랫폼·Firestore·인코딩·모델·WS 측정용 스파이크 서버(`spikes/s0-1/`)와 클라이언트 스크립트, 모의 어댑터 기반 결정론적 Vitest 테스트 및 실행 문서 작성.

## 2026-12-03 KST
- 2026-12-03 S0-2: Drive v3 REST 어댑터(`server/adapters/drive/`), 시나리오 주입 모의 어댑터(`mockDriveStore.ts`), `verifyUploaded`(`DRIVE_VERIFY_SHA256_MODE='required'`) 및 S0-2 스파이크 경로(`spikes/s0-2/routes.ts`)·단위 테스트·실행 문서 추가.
- 2026-12-03 S0-3: 앵무새 차단 순수 함수(`server/domain/parrot.ts`), VERBATIM 골든 복기 러너·프롬프트 초안(`spikes/s0-3/golden-run.ts`, `prompts/review_draft.md`), Live WS 중계·스트림 클라이언트(`spikes/s0-3/relay.ts`, `stream-client.ts`) 및 단위 테스트·실행 문서 추가.
- 2026-12-03 S0 묶음 판정 반영: Live 중계 재개 시 오디오 큐 전송·재연결 실패 종료 통지·첫 턴 토큰 판정, 골든 판정 창을 통화 기록에서 구성(not_judgeable), 드라이브 Range 프록시 경로·403 속도 제한 백오프·not_configured, GET 쓰기 0 모의 DB 검사, boundedSleep 허용 예외.
- 2026-12-03 S0 최종 수정: 골든 sidecar AI/nudge 턴 입력(`loadCallTurns`)·통화별 STT 예외 격리·진입점 `catch`, relay 연속 재연결 상한(`MAX_CONSECUTIVE_RECONNECTS=3`), `gemini-live-map.ts` 순수 매퍼 분리, Drive 프록시 허용 ID 집합(`404`) 및 0바이트 시 `first_byte_ms: null` 반영.
- `server/lib/requestTimeout.ts`(`REQUEST_WAIT_DEADLINE_MS=3000`, `GoogleDriveStore DEFAULT_BUDGET_MS=3000`)는 S0 만들 파일 목록 밖이지만 정본 Part1(121·133·239줄) 구조에 있는 공용 요청 대기 유틸이라 S0-2 재시도에 필요해 `boundedSleep.ts`를 대체하여 앞당겨 만들었다.
- 2026-12-03 AIS 게시 진입점: 루트 `server.ts`·`npm start`(`tsx server.ts`), 공개 시험 안내 `index.html`, Gemini 키는 `ONCALL_V2_GEMINI_API_KEY`를 먼저 읽고 `GEMINI_API_KEY`로 넘어간다. 코드 작성은 Engineering Lead(Grok Bot).
- 2026-12-03 `fhdps89/AICall` `main`이 V2 코드(`03cfbf8`)를 담는다(t738s3659). 구 앱 백업 브랜치 `backup/v2.10.0-pre-v2-20261203`, 태그 `v2.10.0-final`(`b167296`). AIS 재연결이 되지 않아 이 저장소로 Pull한다. `metadata.json`만 구 트리에서 유지하고, `firebase-applet-config.json`은 넣지 않았다.
- 2026-12-03 AIS Republish 「legacy Gemini API configuration」 대응(t742s3689): `ONCALL_V2_GEMINI_API_KEY` 우선은 유지하고, AIS 관례 이름(`GEMINI_API_KEY`, `API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_API_KEY`)을 뒤에 읽는다. `new GoogleGenAI` 옆에 `process.env.GEMINI_API_KEY`·`process.env.API_KEY` 리터럴을 둔다. 「Update app」은 누르지 않는다.
- 2026-12-03 AIS Republish 대화상자 2차 대응(t742s3689): `@google/genai` `^1.0.0`→`^2.24.0`(lock `1.52.0`→`2.24.0`, 구 v2.10.0과 같은 버전), 구 트리 `.aistudio/artifacts/brain/1bc322d0-…/` 해시 일치 복원, `spikes/s0-1/client-sdk-write.ts`가 `FIREBASE_*` 환경 변수 대신 웹 설정 JSON 파일 경로 인자를 읽는다(`FIREBASE_PROJECT_ID`는 V2에서 불필요). `firebase-applet-config.json`은 복원하지 않는다. 「Update app」은 누르지 않는다.
- 2026-12-03 AIS 표지 테스트: `tests/ais-markers.test.ts`가 `@google/genai` 2.x의 `generateContent`·`live.connect`에 V2가 실제로 넘기는 인자 형태(model·contents·config·callbacks, 세션 sendRealtimeInput/sendClientContent)를 검사한다. 네트워크는 타지 않는다.
- 2026-12-03 AIS 표지 테스트: `createModelProber`·`buildGeminiConnectLive`(`spikes/s0-1/main.ts`)를 모의 `GoogleGenAI`로 호출해, 코드가 실제로 넘기는 `generateContent`·`live.connect` 인자(및 `sessionResumption.handle`, `sendRealtimeInput`·`sendClientContent`)를 검사한다. 네트워크는 타지 않는다.
- 2026-12-03 AIS 「Update app」 반영: `server/lib/genai.ts`의 `createServerGoogleGenAI`(선택 `apiKey`, 없으면 `GEMINI_API_KEY`·`API_KEY`, User-Agent `aistudio-build`)를 쓰고, `metadata.json`에 `majorCapabilities`를 추가했다. `spikes/s0-1/main.ts`·`spikes/s0-3/golden-run.ts`는 이 헬퍼를 호출한다. 호출부는 `resolveGeminiApiKey()` 결과를 `apiKey`로 넘겨 `ONCALL_V2_GEMINI_API_KEY` 우선을 유지한다. 헬퍼 자체에는 이 이름을 넣지 않았다(AIS 표지 형태 유지). 헬퍼 테스트는 인자 생략·빈 문자열·`GEMINI_API_KEY`/`API_KEY` 폴백·키 부재 경로를 포함하고, 호출부가 `resolveGeminiApiKey()` 결과(우선 `ONCALL_V2_GEMINI_API_KEY`)를 헬퍼에 넘기는지도 검사한다.
- 2026-12-03 S0 프록시 5분 끊김 대응(미니미 전달 TG 4635, Draft PR): Live 중계가 같은 `call_id`의 새 클라이언트 소켓을 기존 Gemini Live 세션에 붙이고(옛 소켓 close로 세션을 끝내지 않음, 소켓 유실 시 `detachGraceMs` 유예), 리포트에 `client_socket_reconnects`를 Gemini `goAway` 재개와 따로 기록한다. `stream-client.ts`·`ws-hold-client.ts`는 `rolling-socket.ts`로 240초에 선제 재연결하고 1006이면 재연결한다. 측정용 `cut-proxy.ts`·`measure-local-server.ts` 추가. 배포 설정은 바꾸지 않았고 모델 ID도 그대로다.
