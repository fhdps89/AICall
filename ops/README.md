# ops/: 원콜 V2 박스 폴러·독립 감시 (S4-2)

서버는 타이머를 쓰지 않는다. 박스 루틴이 10분마다 아래 두 프로그램을 **한 번씩** 실행한다. 한 번 실행이 한 틱이고 프로세스 안에는 무한 루프·재귀가 없다. 이 저장소는 루틴을 등록하지 않는다(S4 묶음 머지·Republish 뒤 EL이 찬식님 한 줄 확인을 받아 구 루틴 `oncall-feed-wake`·`oncall-feed-check`와 병행 추가, TG 4512 8-2).

| 프로그램 | 하는 일 |
| :--- | :--- |
| `ops/poller/run.py` | §5.2 계약대로 `POST /internal/jobs/*`를 부른다. `lectures/run` 04:00부터(그날 `pending+generating=0`이면 당일 종료, 낮에도 `pending+generating>0`이면 다시), `media/run` 04:00부터 하루 내내, `lectures/preflight` 06:30부터(생성 점검이 끝나고 대기열이 비면 당일 종료), `deliveries/run` 07:00부터 12:00 정각 점검까지(12:00:59까지 포함, 12:01부터 안 부름. `deliveries_enabled=true`일 때만, 당일 종료 없이 창 안 틱마다: 늦게 재생 가능해진 강의·5xx 실패분을 12:00까지 보낸다), `reviews/run` 하루 내내. `remaining>0`이면 바로 다시 부르되 연속 30회 상한, HTTP 오류·타임아웃은 다음 틱, 503(유지보수)이면 그 잡을 멈춘다. |
| `ops/watcher/run.py` | EL 소유 독립 감시. `GET /internal/alerts`의 새 경보를 1회씩 알린다(test 계정은 「[TEST]」). `last_internal_run_at`이 30분 넘게 멈추면, 06:45 이후 프리플라이트 실패가 있으면, 07:15에 재생 불가(발송이 생긴 뒤에는 미발송도)가 있으면 날짜당 1회 알린다(real·test 따로). 06:45·07:15 알림 전송이 실패하면 당일 점검 플래그를 남기지 않아 다음 틱에서 다시 시도한다. 서버 조회가 3번의 실행 연속 실패하면 1회 알린다. |

공통: `ops/common/client.py`(헤더 `X-Internal-Secret`, 요청당 1회, 타임아웃 270초), `ops/common/schedule.py`(KST 시각, 날짜별 상태 파일, 겹침 잠금, 한 줄 JSON 로그), `ops/common/notify.py`(알림 인터페이스).

## 설정

`ops/config.example.json`을 박스에 복사해 쓴다(`ops/config.json`은 `.gitignore`). 파일에는 환경 변수 **이름**만 적고 값은 실행 환경에 둔다.

| 키 | 뜻 |
| :--- | :--- |
| `base_url_env` | 서버 주소가 든 환경 변수 이름(예: `ONECALL_V2_BASE_URL`) |
| `secret_env` | 내부 비밀이 든 환경 변수 이름(`ONCALL_V2_INTERNAL_SECRET`) |
| `notify_command_env` | 알림 전송 명령이 든 환경 변수 이름. 그 명령은 표준 입력으로 본문을 받는다. 텔레그램 토큰·웹훅 주소는 그 명령 쪽(박스)에만 있고 저장소에는 없다. 비어 있으면 표준 출력에만 찍는다. |
| `state_dir` | 상태 파일·잠금 파일 폴더 |
| `request_timeout_sec` | 요청 타임아웃(기본 270초, 서버 예산 240초보다 길게) |
| `deliveries_enabled` | S5-1 서버 경로(`POST /internal/jobs/deliveries/run`)는 들어왔다. AIS Secrets에 VAPID 3개가 들어가고 배포된 뒤에만 `true`로 바꾼다(그 전에는 `false`, 감시의 07:15 미발송 수도 이 값이 true일 때만 센다). |

## 실행

```bash
# 저장소 루트에서
python3 -m ops.poller.run --config ops/config.json
python3 -m ops.watcher.run --config ops/config.json            # 알림 전송
python3 -m ops.watcher.run --config ops/config.json --dry-run  # 표준 출력에만
# 고정 시각 리허설(서버는 실제로 부른다)
python3 -m ops.poller.run --config ops/config.json --now 2026-12-04T06:30:00+09:00
```

로그는 한 줄 JSON(`at`·`component`·`event`·`job`·`remaining`…)이고 비밀·주소는 넣지 않는다.

## 시험

```bash
python3 -m unittest discover -s ops/tests
# 고정 시계 리허설 로그(04:00 생성 → 06:30 프리플라이트 → 07:15 점검)를 파일로 남기려면
ONECALL_REHEARSAL_LOG=/tmp/onecall-rehearsal.jsonl python3 -m unittest discover -s ops/tests -k Rehearsal
```

표준 라이브러리만 쓴다(Python 3.10+). 시험은 네트워크 없이 가짜 서버(`ops/tests/fakes.py`)로 돈다.
