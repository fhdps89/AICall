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

이 저장소의 게시 진입점은 루트 `server.ts`와 `npm start`(`tsx server.ts`)다. `tsx`는 dependencies에 둔다. AI Studio 게시 컨테이너가 실제로 `npm start`를 쓰는지는 Republish 후 실측 전이다. 공개 `GET /`과 `GET /index.html`은 내부 비밀 없이 시험 안내 페이지만 보여 줍니다. 스파이크 경로(`/internal/spike/*`)는 그대로 `X-Internal-Secret`이 필요합니다. 로컬에서 같은 진입점을 쓰려면:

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
2. 필요한 비밀 이름(값은 실행 환경 또는 AIS Secrets에 주입, 저장소 기록 금지):
   - 필수(기동 검사): `FIREBASE_SERVICE_ACCOUNT_JSON`, `ONCALL_V2_INTERNAL_SECRET`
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
