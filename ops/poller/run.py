"""원콜 V2 박스 폴러(§5.2 잡별 호출·종료 계약). 박스 루틴이 10분마다 한 번 실행한다(이 저장소는 루틴을 등록하지 않는다).

한 번 실행 = 한 틱:
  1. `GET /internal/status?date=` (쓰기 없음). 실패하면 이번 틱은 끝(다음 10분 틱).
  2. `lectures/run`: 04:00부터 그날 생성이 끝날 때까지(`pending + generating == 0`이면 당일 점검 종료).
     당일 점검을 끝낸 뒤에도 낮 동안 `pending + generating > 0`(수동 재생성 등)이 보이면 다시 부른다.
  3. `media/run`: 04:00부터 하루 내내.
  4. `lectures/preflight`: 06:30부터. 대기열이 비고 그날 생성 점검도 끝났으면 당일 종료.
  5. `deliveries/run`: 07:00~12:00(S5-1에서 서버 경로가 생긴다. 설정 `deliveries_enabled`가 true일 때만).
  6. `reviews/run`: 하루 내내.
각 잡은 `remaining > 0`이면 곧바로 다시 부르되 연속 30회가 상한이다(31번째 호출 없음). HTTP 오류·타임아웃은 같은 틱에서 다시 부르지 않는다.
유지보수(503)면 그 잡은 이번 틱에서 멈춘다. 프로세스 안에는 무한 루프·재귀가 없고, 겹친 실행은 잠금으로 건너뛴다.
"""

from __future__ import annotations

import argparse
import os
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Protocol

if __package__ in (None, ""):
    sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from ops.common.client import ConfigError, HttpResult, client_from_config, load_config  # noqa: E402
from ops.common.schedule import DayState, JsonLog, RunLock, at_or_after, before, kst_date, parse_iso  # noqa: E402

MAX_CONSECUTIVE_CALLS = 30

LECTURES_RUN = "/internal/jobs/lectures/run"
MEDIA_RUN = "/internal/jobs/media/run"
REVIEWS_RUN = "/internal/jobs/reviews/run"
PREFLIGHT = "/internal/jobs/lectures/preflight"
DELIVERIES_RUN = "/internal/jobs/deliveries/run"

LECTURES_FROM = "04:00"
MEDIA_FROM = "04:00"
PREFLIGHT_FROM = "06:30"
DELIVERIES_FROM = "07:00"
DELIVERIES_UNTIL = "12:00"


class Client(Protocol):
    def post_job(self, path: str, body: Optional[Dict[str, Any]] = None) -> HttpResult: ...

    def get_status(self, date: str, kind: Optional[str] = None) -> HttpResult: ...


@dataclass
class DrainResult:
    calls: int
    reason: str  # 'drained' | 'cap' | 'error' | 'maintenance'
    last: Optional[HttpResult]


def drain(client: Client, path: str, log: JsonLog, body: Optional[Dict[str, Any]] = None) -> DrainResult:
    """`remaining > 0`이면 곧바로 다시 부른다. 상한 30회, 오류·503이면 그 자리에서 멈춘다(재귀 없음, 반복 횟수 고정)."""
    last: Optional[HttpResult] = None
    for index in range(1, MAX_CONSECUTIVE_CALLS + 1):
        last = client.post_job(path, body)
        if not last.ok:
            reason = "maintenance" if last.maintenance else "error"
            log.emit("job_" + reason, job=path, call=index, status=last.status, error=last.error)
            return DrainResult(index, reason, last)
        remaining = last.number("remaining")
        log.emit("job_call", job=path, call=index, remaining=remaining, processed=last.number("processed"))
        if remaining <= 0:
            return DrainResult(index, "drained", last)
    log.emit("job_cap_reached", job=path, calls=MAX_CONSECUTIVE_CALLS)
    return DrainResult(MAX_CONSECUTIVE_CALLS, "cap", last)


def _active(status: HttpResult) -> int:
    lectures = (status.body or {}).get("lectures") or {}
    return int(lectures.get("pending", 0)) + int(lectures.get("generating", 0))


def _not_delivered(status: HttpResult) -> int:
    deliveries = (status.body or {}).get("deliveries") or {}
    return int(deliveries.get("not_delivered", 0))


def tick(now: datetime, client: Client, state: DayState, log: JsonLog, config: Dict[str, Any]) -> None:
    """한 틱. 같은 날 한 번만 할 일은 `state` 플래그로 기억한다(호출 쪽이 저장)."""
    date = kst_date(now)
    if state.roll(date):
        log.emit("day_start", date=date)
    status = client.get_status(date)
    if not status.ok:
        log.emit("status_error", status=status.status, error=status.error)
        return
    if (status.body or {}).get("maintenance") is True:
        log.emit("maintenance_skip")
        return

    # 2. lectures/run
    active = _active(status)
    if (at_or_after(now, LECTURES_FROM) and not state.flag("lectures_done")) or active > 0:
        if state.flag("lectures_done"):
            log.emit("lectures_rerun", active=active)
        result = drain(client, LECTURES_RUN, log)
        if result.reason == "drained" and at_or_after(now, LECTURES_FROM):
            after = client.get_status(date)
            if after.ok and _active(after) == 0 and not state.flag("lectures_done"):
                state.set_flag("lectures_done")
                log.emit("lectures_day_done", date=date)

    # 3. media/run
    if at_or_after(now, MEDIA_FROM):
        drain(client, MEDIA_RUN, log)

    # 4. lectures/preflight (06:30~). 생성이 늦게 끝나면 새로 재생 가능해진 파일도 확인하도록 생성 점검이 끝난 뒤에야 당일 종료.
    if at_or_after(now, PREFLIGHT_FROM) and not state.flag("preflight_done"):
        result = drain(client, PREFLIGHT, log, {"date": date})
        if result.reason == "drained" and state.flag("lectures_done"):
            state.set_flag("preflight_done")
            log.emit("preflight_day_done", date=date)

    # 5. deliveries/run (S5-1 이후)
    if config.get("deliveries_enabled") is True and at_or_after(now, DELIVERIES_FROM) and before(now, DELIVERIES_UNTIL) and not state.flag("deliveries_done"):
        result = drain(client, DELIVERIES_RUN, log)
        if result.reason == "drained" and state.flag("lectures_done"):
            after = client.get_status(date)
            if after.ok and _not_delivered(after) == 0:
                state.set_flag("deliveries_done")
                log.emit("deliveries_day_done", date=date)

    # 6. reviews/run
    drain(client, REVIEWS_RUN, log)


def main(argv: Optional[List[str]] = None, environ: Optional[Dict[str, str]] = None, clock: Optional[Callable[[], datetime]] = None) -> int:
    parser = argparse.ArgumentParser(description="원콜 V2 박스 폴러: 한 번 실행 = 한 틱")
    parser.add_argument("--config", required=True)
    parser.add_argument("--now", help="고정 시각(ISO 8601, 리허설용)")
    args = parser.parse_args(argv)
    env = dict(os.environ if environ is None else environ)
    fixed = parse_iso(args.now) if args.now else None
    if args.now and fixed is None:
        parser.error("--now must be an ISO 8601 time with an offset")
    now_fn = clock or (lambda: fixed or datetime.now(timezone.utc))
    config = load_config(args.config)
    log = JsonLog("poller", now_fn)
    try:
        client = client_from_config(config, env)
    except ConfigError as error:
        log.emit("config_error", error=str(error))
        return 2
    state_dir = str(config.get("state_dir", "/tmp/onecall-v2-ops"))
    with RunLock(os.path.join(state_dir, "poller.lock")) as acquired:
        if not acquired:
            log.emit("skip_overlap")
            return 0
        state = DayState.load(os.path.join(state_dir, "poller-state.json"))
        try:
            tick(now_fn(), client, state, log, config)
        finally:
            state.save()
    return 0


if __name__ == "__main__":
    sys.exit(main())
