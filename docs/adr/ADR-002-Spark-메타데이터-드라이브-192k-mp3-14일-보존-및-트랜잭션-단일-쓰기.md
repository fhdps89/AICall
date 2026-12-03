# ADR-002: Spark 메타데이터 + 드라이브 192k MP3 14일 보존 및 트랜잭션 단일 쓰기

- 상태: 승인됨 (설계서 v1.8 §3·§5, 찬식님 결정 TG 4512). 구현 단계 S1-4
- 근거 문서: 설계서 v1.8 §3(저장소)·§5(단일 쓰기 경로), 업무지시서 v2.0 Part1 §1.4·§2.4·§3.4, Part2 S1-4

## 맥락

- Firebase는 Spark(무료)라서 Cloud Storage 버킷을 쓸 수 없고 Firestore 쓰기는 하루 2만 건이다. 완성 오디오(강의·통화 녹음)는 운영자 구글 드라이브에 둔다.
- 오디오는 44.1kHz 모노 192kbps MP3 한 형식이다. 10명·14일 기준 합계가 약 3.1GB라 보관 14일이면 충분하다.
- 한 필드를 두 모듈이 함께 쓰면 상태가 어긋난다. 드라이브 관련 필드와 감사 기록은 MediaModule 하나가 쓴다.
- 드라이브 공개 링크·서명 URL·브라우저용 토큰은 금지다. 재생은 서버 프록시가 Range로 읽어 넘긴다.

## 결정

1. **메타데이터는 Firestore, 파일은 드라이브.** 경로는 `원콜V2/lectures/{uid}/{YYYY-MM-DD}_v{n}.mp3`, `원콜V2/recordings/{uid}/{YYYY-MM-DD}_{call_id}.mp3`로 평탄하다(날짜 폴더 없음). 사용자 폴더 ID는 `system_state/drive.user_folders`에 캐시하고, 같은 사용자 폴더를 동시에 만들려 하면 트랜잭션 안 재확인으로 먼저 기록한 값에 모인다.
2. **올린 파일은 검증하고, 실패하면 즉시 영구 삭제한다.** 바이트 수, SHA-256(`DRIVE_VERIFY_SHA256_MODE='required'`: 값이 없어도 실패, 대체 검증 없음, §3.6 #21의 EL 선택=설계서 v1.8), Range 처음 16KB가 206, 휴지통 아님. 파일은 MIME `audio/mpeg`, 설명에 uid·날짜·종류·비트레이트·표본 추출률·바이트 수·SHA-256 7항목을 적고 공개 권한은 만들지 않는다. 재개 가능 업로드만 쓴다.
3. **14일 보존.** D일(KST)에 올린 파일의 `expires_at`은 D+14일 04:00(KST)이다. `POST /internal/jobs/media/run`(API-43)이 지난 파일을 영구 삭제하고 `drive_file_id`·`drive_path`·`expires_at`을 비우며 `playable=false`로 둔다. 강의 `script_text`는 남긴다. 삭제가 실패하면 메타가 남아 다음 `media/run`이 다시 시도하고, 그 파일의 MediaAudit delete fail이 3건이 되면 `DRIVE_DELETE_FAILED`(날짜당 1건)를 올린다. 시간 예산(240초) 안에서 `{remaining, processed}`를 돌려준다.
4. **쿼터는 04:00 `media/run`과 06:30 프리플라이트에서 `about.get`으로 본다.** 한도가 있고 사용량이 90% 이상이면 `QUOTA_90`(날짜당 1건). 한도가 없으면(무제한) 경보 없음.
5. **감사.** 업로드·검증·삭제·만료·프리플라이트·다운로드 실패마다 `MediaAudit` 1건. 재생 Range 요청마다는 쓰지 않는다(GET은 쓰기 0건).
6. **고아 파일(메타와 파일 불일치)의 경보 코드는 `ORPHAN_ALERT_CODE = null`.** 로그 한 줄과 MediaAudit 한 건만 남기고 `ops_alerts`는 만들지 않으며 파일도 지우지 않는다(고정 14코드 유지, §3.6 #12의 EL 선택=설계서 v1.8).
7. **인증 실패.** 자격 증명이 없거나 갱신 토큰이 거부되면 새 서버(`server/index.ts`)는 기동을 거부한다. 기동 중에 거부되면 업로드·재생 프록시를 `DRIVE_AUTH_FAILED`로 막고(`DriveAuthGuard`), `media/run`의 쿼터 확인이 성공하면 풀린다. 드라이브 비밀 3개의 필수 검사는 새 서버 기동 경로에만 걸고 게시 진입점(루트 `server.ts`)은 바꾸지 않는다.
8. **속도 제한.** 429·403 rate limit은 같은 요청 안에서 `requestTimeout.ts` 경유 지수 백오프로 재시도하고, 시간 예산을 넘으면 `deferred` + `next_retry_at`(+10분)으로 넘긴다.
9. **쓰기 소유.** `DailyLecture`의 `drive_*`·`playable`·`expires_at`, `CallRecording` 전체, `MediaAudit`, `system_state/drive`는 MediaModule만 쓴다. 강의 `ready` 커밋은 LectureModule 트랜잭션 하나이고 그 안의 미디어 필드는 MediaModule 함수(`lectureMediaFields`/`writeLectureMedia`)가 만든다.

## 결과

- Firestore 읽기를 아끼려고 `Db.list(collection, filter?)`를 추가했다(직계 문서만, 필드 하나의 `==`/`<=`/`>=`). 만료 강의는 계정마다 `expires_at <= now` 범위 질의 1번으로 찾고, 만료 처리 뒤 `expires_at`을 비워 다시 잡히지 않게 한다. 컬렉션 그룹 질의는 쓰지 않는다.
- 녹음은 통화 문서를 전부 읽지 않으려고 드라이브 사용자 폴더를 훑어 파일 이름의 날짜로 후보를 거른 뒤 그 후보의 메타만 읽는다. 같은 훑기에서 04:00~05:00 run이 고아 파일을 찾는다(오늘 날짜 파일은 메타 커밋 전일 수 있어 제외).
- 녹음 업로드 재시도(`upload_pending` 대상 훑기)와 통화 녹음 연결은 S3-1, `last_internal_run_at` 갱신은 LectureModule 쪽(S4-1/2)이라 이 단계에서 하지 않았다.
- `ONCALL_V2_DRIVE_FOLDER_ID`(선택)는 `system_state/drive`에 루트가 없을 때만 루트 `원콜V2`의 시작값으로 한 번 쓴다. 시작값이 없으면 루트 폴더를 이름으로 찾거나 만든다.
- 프로세스 메모리의 인증 차단 상태는 프로세스가 여럿이면 각자 가진다. 한 프로세스가 막혀도 다른 프로세스는 다음 호출에서 스스로 알게 된다.
