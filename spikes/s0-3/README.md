# S0-3 통화·복기 스파이크 (EL 실행 절차 및 결과표 양식)

> **보안·데이터 원칙**:
> - 비밀 값은 AIS Secrets 또는 실행 환경 변수로만 주입한다. 저장소·로그·결과표에 비밀 값·토큰·현행 앱 키를 절대 적지 않는다.
> - 골든셋 10건 오디오/전사는 **`spikes/golden/`에만** 두고(이미 `.gitignore` 등록됨), 스파이크 완료 후 즉시 삭제한다. **절대로 PR·로그·커밋에 포함하지 않는다.**

---

## 1. 사전 준비 (찬식님 / EL)

1. V2 전용 Gemini API 키(`ONCALL_V2_GEMINI_API_KEY`(우선) 또는 `GEMINI_API_KEY`, 그다음 AIS 관례 `API_KEY` 등)를 AIS Secrets 또는 실행 환경에 설정한다(현행 앱 키 사용 금지).
2. 스파이크 서버(`npm run spike:s0-1`)는 `ONCALL_V2_GEMINI_API_KEY`(우선) 또는 `GEMINI_API_KEY`(그다음 AIS 관례 이름)가 설정된 경우에만 `/internal/spike/live` WS 중계와 `/internal/spike/live/report` 조회 경로를 등록한다. 키가 없으면 등록하지 않으며(404), `golden-run.ts`는 빠진 비밀 이름만 로그하고 종료한다.
3. 골든셋 10건(16kHz 16-bit mono PCM 또는 WAV/MP3)을 작업 공간 `spikes/golden/`에 배치한다.

---

## 2. 수용 기준 4~5: 프록시 경유 15분 통화·`goAway` 재개·토큰·주입 실측

### 2-1. 15분 스트리밍 클라이언트 실행 (`stream-client.ts`)
```bash
SPIKE_LIVE_WS_URL="wss://<HOST>/internal/spike/live" \
ONCALL_V2_INTERNAL_SECRET="$ONCALL_V2_INTERNAL_SECRET" \
SPIKE_PCM_PATH="spikes/golden/<sample>.pcm" \
SPIKE_STREAM_MINUTES=15 \
npx tsx spikes/s0-3/stream-client.ts
```
- 클라이언트는 `{"type":"init","call_id":"..."}` 전송 후 `ready`를 수신하면 20ms 간격으로 `[4B uint32BE seq + 640B 16kHz mono PCM]` 바이너리 프레임을 15분간 전송한다.
- 실행 중 `SPIKE_INJECT_TEXT_AT_SEC`(기본 60초) 경과 시 `{"type":"inject_text","kind":"nudge","text":"..."}`를 1회 전송해 세션 중 텍스트 턴 주입 가능 여부를 확인한다.
- 서버는 `goAway` 수신 시 현재 턴 완료(`turnComplete`)를 기다린 뒤 `resumeHandle`로 재연결하고 시각·소요 ms·첫 턴 `promptTokenCount` 수신 여부를 메모리에 기록한다.

- 호스팅 계층이 연결당 약 300초에 WS를 끊어도 통화가 이어지도록, 클라이언트는 소켓이 `ready`를 받아 현재 소켓이 된 시점(promote)부터 `SPIKE_ROLLOVER_SEC`(기본 240초)가 지나면 새 소켓을 먼저 붙인 뒤 옛 소켓을 닫고(`rolling-socket.ts`; TCP 연결·`ready` 대기 시간은 세지 않으므로 호스팅 컷 300초보다 충분히 작게 잡는다), 1006 등으로 먼저 끊기면 같은 `call_id`로 재연결한다. 재연결은 250ms부터 2배씩(최대 5초) 늘리는 백오프로 하고, 끊긴 뒤 25초(서버 `detachGraceMs` 30초보다 짧게) 안에 `ready`를 못 받으면 포기한다. 소켓 하나의 시도는 열기 전·후를 합쳐 `ready`를 받을 때까지 10초(남은 재연결 예산이 더 적으면 그만큼)가 지나면 끊고 다시 시도하며, 25초 예산은 현재 소켓을 잃은 순간부터 잰다. 공백 중 보관 버퍼(500프레임)가 차면 가장 오래된 프레임부터 버리고 `gap_frames_dropped`로 센다. 서버는 같은 `call_id`의 새 소켓을 기존 Live 세션에 붙이며, 이미 끝난 `call_id`로 `init`이 오면 새 세션을 만들지 않고 `ended`를 보낸 뒤 1000으로 닫는다.
- 클라이언트는 `init`에 `attach_reason`(`initial`·`rollover`·`reconnect`)을 실어 보낸다. 리포트의 소켓 필드 3종은 다음과 같다. 서로 합이 맞지 않을 수 있다(`attach_reason`이 없거나 알 수 없는 값은 `attaches`에만 더한다).
  - `client_socket_attaches`: 기존 세션에 붙은 새 소켓 전체 합계.
  - `client_socket_rollovers`: 그중 클라이언트가 `rollover`(선제 교체)로 밝힌 수.
  - `client_socket_reconnects`: 그중 `reconnect`(비정상 끊김 뒤 재연결)로 밝힌 수만 센다.
  - 이 값들과 `go_away_count`·`resumes`(Gemini 재개)는 별개다.
  - 클라이언트 종료 로그의 `client_socket_rollover_attempts`·`client_socket_reconnect_attempts`는 시도 횟수라서, 서버 리포트의 성공한 attach 수(위 `rollovers`·`reconnects`)보다 크거나 같다.
- 종료: 클라이언트는 목표 시간이 되면 프레임 전송을 멈추고 `end`를 보내며, `ended`를 받을 때까지 소켓이 `ready`될 때마다 `end`를 다시 보낸다(서버 `end`는 멱등). 10초 안에 `ended`가 없으면 `end_timeout`으로 닫고 `completed_normally=false`, 종료 코드 1로 끝낸다.
- 로컬 재현: `spikes/s0-3/measure-local-server.ts`(포트 18080)와 `cut-proxy.ts`(`PROXY_PORT=18081 CUT_AFTER_SEC=300`)를 띄우고 클라이언트를 프록시 포트로 연결한다.

### 2-2. 결과 리포트 조회 (읽기 전용, 쓰기 0)
```bash
curl -sS "https://<HOST>/internal/spike/live/report" \
  -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
```
- `go_away_count`, `resumes[].duration_ms`, `resumes[].used_resume_handle`, `first_turn_prompt_token_received`, `first_turn_prompt_token_count`, `text_injections[]`를 확인한다.

---

## 3. 수용 기준 6: 골든셋 10건 VERBATIM STT + 복기 CSV 생성 (`golden-run.ts`)

```bash
GEMINI_API_KEY="$GEMINI_API_KEY" \
GOLDEN_OUTPUT_PATH="/tmp/s0-3-golden-review.csv" \
npx tsx spikes/s0-3/golden-run.ts
```
- 각 오디오 파일의 사용자 트랙은 `gemini-3.5-transcribe` VERBATIM STT로 전사한다.
- 같은 `<call_id>`의 sidecar 파일(`spikes/golden/<call_id>.turns.json`, E-10 `TranscriptTurn[]` 배열)이 있으면 코치(`ai`)·`system_nudge` 턴을 복기 프롬프트 입력(`Coach (AI) & System Nudge Turns`)에 함께 넣어 `retrieval_result`를 근거 있게 판정하고, 인출 발화 직전 AI 3턴 + `system_nudge` 창으로 `server/domain/parrot.ts`의 `judgeParrot()` 차단 여부를 계산한다.
- sidecar 파일이 없거나 AI·`system_nudge` 턴이 없으면 해당 통화의 `parrot_blocked`는 `not_judgeable`(`parrot_similarity` 및 `retrieval_result` 빈 값)로 기록되며, 수용 기준 6(앵무새 졸업 오탐 0건)은 판정할 수 없다.
- 한 통화의 STT 또는 sidecar 읽기에서 예외가 발생하면 `failedCalls`에 `error_class`만 기록(해당 통화 CSV 행 없음)하고 다음 통화로 계속 진행한다.
- **골든셋 파일·sidecar는 `spikes/golden/` 에만 두고 커밋 금지**(`.gitignore` 등록됨). sidecar 형식 예시(가짜 문장, E-10 `TranscriptTurn[]`):
  ```json
  [
    {
      "seq": 1,
      "speaker": "ai",
      "source": "live_output",
      "text": "Could you tell me about your hotel check-in?",
      "offset_ms": 0,
      "pause_ms": 0
    },
    {
      "seq": 2,
      "speaker": "system_nudge",
      "source": "server",
      "text": "Ask the user to say I would like to check in.",
      "offset_ms": 1200,
      "pause_ms": 0
    },
    {
      "seq": 3,
      "speaker": "user",
      "source": "verbatim_stt",
      "text": "I want check in please.",
      "offset_ms": 2500,
      "pause_ms": 120
    }
  ]
  ```
- 출력 CSV 열: `call_id,type,user_phrase,natural_phrase,retrieval_result,parrot_similarity,parrot_blocked,chansik_verdict`
- 생성된 CSV는 저장소 밖(`/tmp/s0-3-golden-review.csv`)에 두고 찬식님 육안 승인을 받는다.
- **완료 후 정리**:
  ```bash
  rm -rf spikes/golden/*
  ```

---

## 4. EL 결과표 양식 (수용 기준 4~6번)

| 기준 | 확인 항목 | 측정 결과 | 처리안 / 비고 |
| :--- | :--- | :--- | :--- |
| 4 | 프록시 경유 15분 연속 통화(`goAway` 재개 1회 이상 포함, 끊김 없이 `ended`) | | `go_away_count` / `resumes[].duration_ms` 기록 |
| 5-a | 첫 턴에 `promptTokenCount` 수신 여부 | | `first_turn_prompt_token_received` / 값 기록 |
| 5-b | Live 세션 중 텍스트 턴 주입(`inject_text`) 동작 여부 | | `text_injections[].ok` 기록 |
| 6 | 골든셋 10건 앵무새 졸업 오탐 0건 및 찬식님 CSV 육안 승인 | | 오탐 건수 / 찬식님 승인 일시 |
