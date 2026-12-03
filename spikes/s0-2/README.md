# S0-2 드라이브 저장 경로 실증 스파이크 (EL 실행 절차 및 결과표 양식)

> **보안 원칙**: 비밀 값은 AIS Secrets 또는 실행 환경 변수로만 주입한다. 저장소·로그·결과표에 비밀 값이나 토큰을 절대 적지 않는다. 합성 파일 외 업로드·수동 폴더 파일 삭제·공개 공유 링크 설정을 금지한다.

---

## 1. 사전 준비 (찬식님 / EL)

1. Google Cloud 프로젝트에서 OAuth 2.0 클라이언트 발급 및 동의 화면 설정.
2. 저장 소유자 계정의 `https://www.googleapis.com/auth/drive.file` 범위 갱신 토큰 발급.
3. AIS Secrets에 아래 비밀 입력(값 기록 금지):
   - 필수(드라이브 스파이크 활성 조건):
     - `ONCALL_V2_DRIVE_CLIENT_ID`
     - `ONCALL_V2_DRIVE_CLIENT_SECRET`
     - `ONCALL_V2_DRIVE_REFRESH_TOKEN`
   - 선택(기존 수동 `lectures` 폴더 접근 판정용):
     - `ONCALL_V2_DRIVE_FOLDER_ID`
4. 위 3개 필수 드라이브 비밀이 모두 설정된 경우에만 스파이크 서버(`npm run spike:s0-1`)가 `/internal/spike/drive/*` 경로를 등록한다. 하나라도 빠지면 S0-1 기동은 유지되고 드라이브 스파이크 경로만 비활성화된다.

---

## 2. 검증 정책 기록 (§3.6 #21)

- `DRIVE_VERIFY_SHA256_MODE = 'required'` (2026-12-03 EL 선택, 찬식님 확인 대기 항목)
- 업로드 검증(`verifyUploaded`)은 설계서 v1.8 기준으로 ① `getMeta` 바이트 수 일치 ② `sha256Checksum` 일치(미제공 `null`이면 `sha256_unavailable`로 실패, 대체 검증 없음) ③ `readRange(0..16383)` HTTP `206` 순으로 검사하며, 하나라도 어긋나면 즉시 `deleteForever`를 1회 호출한다.

---

## 3. 수용 기준 6~11번 EL 실측 절차

모든 호출에는 `X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET` 헤더가 필요하다.

### [기준 6] 기존 폴더 접근 판정 및 처리안 (`probe-existing`)
```bash
curl -sS -X POST "https://<HOST>/internal/spike/drive/probe-existing" \
  -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
```
- `existing_access: "ok"`이면 시험 파일 영구 삭제 후 기존 `lectures` ID를 `system_state/drive`에 저장하고 서버 루트 `원콜V2`·`recordings`를 생성한다.
- `"403"`, `"404"`, 또는 `"not_configured"`(`ONCALL_V2_DRIVE_FOLDER_ID` 미설정)이면 서버가 새 루트 `원콜V2`와 하위 `lectures`·`recordings` 3개 폴더를 생성해 `system_state/drive`에 저장하며 기존 폴더에는 재시도하지 않는다.

### [기준 7·11] 8.5MB 왕복 검증 및 SHA-256 제공 여부 (`roundtrip`)
```bash
curl -sS -X POST "https://<HOST>/internal/spike/drive/roundtrip" \
  -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
```
- 8.5MB(`8_912_896` 바이트) 합성 파일을 `uploadType=resumable`로 업로드한 뒤 크기·SHA-256·Range `0..16383` HTTP `206`을 검증하고 영구 삭제 및 `404` 삭제 확인까지 수행한다.
- 응답의 `ok`, `reason`, `timings_ms`로 드라이브 API의 `sha256Checksum` 제공 여부를 판정한다.

### [기준 8] `drive.file` 범위에서 `about.get` (`quota`)
```bash
curl -sS "https://<HOST>/internal/spike/drive/quota" \
  -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
```
- 쓰기 0건으로 `about.get` (`fields=storageQuota`) 호출 가능 여부와 오류 분류를 확인한다.

### [기준 10] 서버 프록시 Range 첫 바이트 지연 (`proxy/:fileId` + `stream-test`)
```bash
curl -sS -X POST "https://<HOST>/internal/spike/drive/stream-test" \
  -H "X-Internal-Secret: $ONCALL_V2_INTERNAL_SECRET"
```
- `GET /internal/spike/drive/proxy/:fileId`는 `X-Internal-Secret` 검사 후 라우터 내부 허용 `fileId` 집합에 들어 있는 ID(`stream-test`가 업로드 직후 등록하고 삭제 직후 제거)만 허용해 `Range` 헤더(`bytes=0-16383` 등)를 드라이브에 전달하고 HTTP `206`·응답 헤더·본문 스트림을 중계한다(쓰기 0건). 허용 집합에 없는 ID는 드라이브 호출 없이 빈 본문 `404`로 차단한다.
- `POST /internal/spike/drive/stream-test`는 합성 파일을 업로드해 허용 집합에 등록한 뒤 자기 자신의 `GET /internal/spike/drive/proxy/:fileId` 경로로 HTTP Range 요청(`bytes=0-16383`)을 보내 첫 바이트 수신까지의 `first_byte_ms`(수신 바이트가 0이면 `null`)를 측정하고 영구 삭제 및 허용 집합 제거를 수행한다.

### [기준 9] OAuth 동의 화면 상태 확인 (Google Cloud 콘솔)
- 동의 화면 게시 상태(`Testing` vs `Production`), Testing 7일 만료 영향, Production 전환 및 `drive.file` 앱 검증 필요 여부를 확인한다.

---

## 4. EL 결과표 양식 (수용 기준 6~11번)

| 기준 | 확인 항목 | 측정 결과 | 처리안 / 비고 |
| :--- | :--- | :--- | :--- |
| 6 | 기존 폴더 접근 판정 (`probe-existing`: `ok` / `403` / `404` / `not_configured`) | | |
| 7 | 8.5MB `resumable` 업로드 → SHA-256·Range 206 → 영구 삭제 (`timings_ms`) | | |
| 8 | `about.get` (`storageQuota`) `drive.file` 범위 호출 가능 여부 | | |
| 9 | OAuth 동의 화면 상태 (`Testing`/`Production`), 7일 만료·검증 여부 | | |
| 10 | 서버 프록시 Range 첫 바이트 지연 (`first_byte_ms`) | | |
| 11 | Drive `sha256Checksum` 메타 제공 여부 (§3.6 #21) | | 선택: `DRIVE_VERIFY_SHA256_MODE='required'` |
