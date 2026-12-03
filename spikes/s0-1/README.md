# S0-1 플랫폼 제약 실측 스파이크 (EL 실행 절차 및 결과표 양식)

> **보안 원칙**: 비밀 값은 AIS Secrets 또는 실행 환경 변수로만 주입한다. 저장소·로그·결과표에 비밀 값을 절대 적지 않는다(이름과 참/거짓만 기록). 측정 결과 파일(mp3 등)은 저장소에 커밋하지 않는다.

---

## 1. 사전 준비 (찬식님 / EL)

1. Firebase 프로젝트 `aicall-v2` 생성(Spark, Authentication + Cloud Firestore `(default)` DB만, Storage 버킷 생성 금지).
2. `firestore.rules` 게시:
   ```bash
   firebase deploy --only firestore:rules
   ```
   (게시 대상 DB가 `(default)`인지 확인)
3. 새 AI Studio 앱 생성(V2 저장소 `fhdps89/AICall-V2`에만 연결) 및 AIS Secrets에 아래 비밀 입력:
   - `FIREBASE_SERVICE_ACCOUNT_JSON` (발급 막힐 경우 대체안 `SERVER_UID` 확인)
   - `ONCALL_V2_INTERNAL_SECRET` (32바이트 이상 무작위 문자열)
   - `ONCALL_V2_GEMINI_API_KEY`(우선), 없으면 `GEMINI_API_KEY`, 그다음 `API_KEY`·`GOOGLE_API_KEY`·`GOOGLE_GENAI_API_KEY` (V2 전용 키, 현행 앱 키 사용 금지. 운영자는 우선 이름을 쓴다)
4. AIS 앱 서버 진입점 규칙(`npm start` vs `dist/` 등) 확인(`[미확인]`).

> **서버 타이머·시각 허용 예외**:
> - `server/lib/requestTimeout.ts` (`REQUEST_WAIT_DEADLINE_MS = 3000`, `requestWait(ms)`): **정본 Part1 §1.4 공용 요청 대기 유틸** (요청 처리 완료 전에 끝나는 Drive 429/403 지수 백오프 대기만 허용하며, `spikes/s0-1/main.ts`를 포함한 서버 코드는 직접 `setTimeout`을 부르지 않고 이 유틸만 경유한다).
> - `server/adapters/clock.ts` (`SystemClock.now()`의 무인자 `new Date()`): **Clock 구현 자체라 허용 예외** (나머지 서버 코드는 주입된 `Clock.now()`만 사용한다).

---

## 2. 로컬 / 컨테이너 빌드 및 기동 명령

```bash
npm install
npm run typecheck
npm test
npm run lint
npm run build
npm run spike:s0-1
```

---

## 3. 수용 기준 6~10번 EL 실측 절차

### [기준 6] 비밀 누락 시 게시 컨테이너 기동 거부
1. `FIREBASE_SERVICE_ACCOUNT_JSON` 또는 `ONCALL_V2_INTERNAL_SECRET` 중 하나를 비운 상태로 `npm run spike:s0-1` 실행(또는 게시 컨테이너 기동).
2. 종료 코드 `1` 및 로그에 **빠진 비밀 이름만** 출력되고 값·길이·앞자리가 전혀 출력되지 않는지 확인.

### [기준 7] Admin SDK 쓰기 성공 & 클라이언트 SDK `PERMISSION_DENIED`
1. Admin SDK 쓰기/읽기/삭제 왕복(내부 비밀 헤더 필수):
   ```bash
   curl -sS -X POST "https://<HOST>/internal/spike/firestore-write" \
     -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
   ```
2. 클라이언트 SDK 쓰기 차단 확인(Firebase 웹 설정 JSON 파일 경로를 첫 인자로 준다. 환경 변수는 쓰지 않는다):
   ```bash
   npx tsx spikes/s0-1/client-sdk-write.ts <웹설정.json 경로>
   ```
3. 두 결과를 각 한 줄씩 아래 결과표에 기록.

### [기준 8] 플랫폼 제약(WS 15분·제한시간·인스턴스·CPU·FS·콜드 스타트)
1. 플랫폼 정보 조회(Firestore 쓰기 0건):
   ```bash
   curl -sS "https://<HOST>/internal/spike/platform" \
     -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
   ```
   - `fs_type` 확인(메모리 기반 `tmpfs`/`ramfs` 여부), `instance`, `uptime_ms`, `node_version`, `ffmpeg_available`, `secrets_present` 기록.
2. WS 15분 유지 측정:
   ```bash
   SPIKE_WS_URL="wss://<HOST>/internal/spike/ws-echo" \
   ONCALL_V2_INTERNAL_SECRET="$ONCALL_V2_INTERNAL_SECRET" \
   npx tsx spikes/s0-1/ws-hold-client.ts
   ```
   - 연결당 약 300초에 끊는 호스팅이면 클라이언트가 `SPIKE_ROLLOVER_SEC`(기본 240초)에 새 소켓으로 선제 교체하고, 끊기면 재연결한다. 종료 로그의 `client_socket_rollovers`·`client_socket_reconnects`·`attach_attempts_failed`·`missed_pings`를 기록한다. 앞의 두 값은 현재 소켓이 되는 시점(promote)에 분류한 성공한 승격 수다(처음 승격은 `initial`이라 어느 쪽에도 넣지 않는다. 시도 중 `ready` 전에 닫힌 횟수는 `attach_attempts_failed`). ws-echo 서버는 서버 쪽 카운터가 없으므로 이 값은 클라이언트 로그로만 본다. Live 중계(S0-3)는 같은 기준 값을 서버 리포트에 `attach_class` 메시지로 받아 센다(`spikes/s0-3/README.md` 참조).
3. Cloud Run 요청 제한시간 설정값, 최대/최소 인스턴스 수, 요청 밖 CPU 할당 여부, 콜드 스타트 측정(ms) 기록.

### [기준 9] 오디오 인코더(`ffmpeg` / `lamejs`) 및 `ffprobe` 검증
1. 6분 합성음(44.1kHz 모노 192k mp3) 인코딩 호출:
   ```bash
   curl -sS -X POST "https://<HOST>/internal/spike/encode" \
     -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
   ```
2. 생성된 mp3 내려받기(`enc=ffmpeg` 또는 `enc=lamejs`, 저장소 밖에 저장):
   ```bash
   curl -sS "https://<HOST>/internal/spike/encode/output?enc=lamejs" \
     -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET" -o /tmp/spike-lamejs.mp3
   ```
3. 박스에서 `ffprobe` 검증(미설치 시 실패 처리):
   ```bash
   ffprobe -v error -show_entries stream=sample_rate,bit_rate,channels /tmp/spike-lamejs.mp3
   ```
   기대값: `sample_rate=44100`, `bit_rate=192000`, `channels=1`. (`ffmpeg`가 있으면 `enc=ffmpeg`도 동일 확인)

### [기준 10] Gemini 모델 실호출 및 TTS 낭독 속도 계수
1. 고정 짧은 입력 1회씩 호출(반복 호출 금지):
   ```bash
   curl -sS -X POST "https://<HOST>/internal/spike/models" \
     -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
   ```
2. 각 모델의 `{model_id, ok, latency_ms, error_class}`, TTS `tts_speech_rate`(`chars`, `duration_sec`, `chars_per_sec`), 실제 Gemini 키 비밀 이름·주입 방식·과금 주체를 기록.

---

## 4. EL 결과표 양식 (수용 기준 6~10번)

### 6. 기동 거부(Fail-Closed)
| 항목 | 측정 결과 |
| :--- | :--- |
| 누락 비밀 테스트 경우 | (예: `ONCALL_V2_INTERNAL_SECRET` 누락) |
| 종료 코드 | |
| 로그 원문 (비밀 값 마스킹 확인) | |

### 7. Firestore 쓰기 권한 분리 (`(default)` DB)
| 구분 | 한 줄 결과 |
| :--- | :--- |
| Admin SDK (`POST /internal/spike/firestore-write`) | |
| Client SDK (`client-sdk-write.ts`) | |
| 서비스 계정 키 발급 막힘 시 `SERVER_UID` 대체안 사용 여부 | |

### 8. 게시 컨테이너 플랫폼 제약
| 항목 | 측정 결과 |
| :--- | :--- |
| AIS 서버 진입점 규칙 (`[미확인]` 해소) | |
| WS 15분 유지 여부 (끊긴 시각 · `close_code`) | |
| HTTP 요청 제한시간 (초) | |
| 인스턴스 수 / 동시성 설정 | |
| 요청 밖 CPU 할당 여부 | |
| 파일 시스템 종류 (`fs_type` · 메모리 기반 여부) | |
| 콜드 스타트 시간 (ms) | |

### 9. 오디오 인코더 및 `ffprobe`
| 항목 | 측정 결과 |
| :--- | :--- |
| `ffmpeg` (`libmp3lame`) 유무 | |
| `ffmpeg` 6분 인코딩 시간 (ms) / 바이트 | |
| `lamejs` 6분 인코딩 시간 (ms) / 바이트 | |
| `ffprobe` 결과 (`sample_rate`, `bit_rate`, `channels`) | |

### 10. 모델 실호출 및 Gemini 키
| `model_id` | `ok` | `latency_ms` | `error_class` | 비고 |
| :--- | :--- | :--- | :--- | :--- |
| `gemini-3.8-live` | | | | |
| `gemini-3.5-transcribe` | | | | |
| `gemini-3.8-flash` | | | | |
| `gemini-3.8-flash-tts` (Flex) | | | | |

| 추가 확인 항목 | 측정 결과 |
| :--- | :--- |
| Gemini 키 비밀 이름 (§1.5 표 확정값) | |
| Gemini 키 주입 방식 및 과금 주체 | |
| TTS 낭독 속도 계수 (`chars` / `duration_sec` / `chars_per_sec`) | |
