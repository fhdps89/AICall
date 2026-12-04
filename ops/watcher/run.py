"""원콜 V2 독립 감시(EL 소유). 폴러와 따로, 박스 루틴이 10분마다 한 번 실행한다(이 저장소는 루틴을 등록하지 않는다).

한 번 실행 = 한 번 점검(쓰기 없는 GET만 부른다):
  1. 경보: `GET /internal/alerts?since=어제` → 아직 보내지 않은 경보만 보낸다. 보낸 키는 로컬 상태 파일에 남겨 같은 경보를 두 번 보내지 않는다.
     test 계정 경보는 「[TEST]」 머리말.
  2. 폴러 생존: 04:30 이후 `last_internal_run_at`이 30분 넘게 멈췄으면 날짜당 1회 알린다(폴러가 죽어 경보까지 멈추는 단일 실패점 방지).
  3. 06:45 이후 프리플라이트 결과: real·test를 따로 보고, 실패가 있으면 날짜당 1회 알린다(test는 「[TEST]」). 결과를 본 뒤 그 종류의 당일 점검 종료.
  4. 07:15 이후 미발송·재생 불가: real·test를 따로 보고, 있으면 날짜당 1회 알린다(test는 「[TEST]」). 보고 나면 정상이든 아니든 당일 점검 종료.
     구독이 없어 건너뛴 사용자는 빼고, 미발송은 S5-1 발송이 생긴 뒤(설정 `deliveries_enabled`)에만 센다.
  5. 서버 응답 실패가 연속 3번의 실행에서 이어지면 날짜당 1회 알린다.
프로세스 안에는 무한 루프·재귀가 없다. 알림 전송이 실패하면 「보냄」으로 기록하지 않고 다음 실행에서 한 번 더 시도한다.
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Protocol

if __package__ in (None, ""):
    sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from ops.common.client import ConfigError, HttpResult, client_from_config, load_config  # noqa: E402
from ops.common.notify import Notifier, build_notifier, format_alert, with_prefix  # noqa: E402
from ops.common.schedule import DayState, JsonLog, RunLock, at_or_after, kst_date, parse_iso, previous_date, to_kst  # noqa: E402

POLLER_ALIVE_FROM = "04:30"
POLLER_STALE_AFTER = timedelta(minutes=30)
PREFLIGHT_CHECK_FROM = "06:45"
DELIVERY_CHECK_AT = "07:15"
UNREACHABLE_NOTIFY_AFTER = 3
MAX_ALERTS_PER_RUN = 50
ACCOUNT_KINDS = ("real", "test")


class Client(Protocol):
    def get_status(self, date: str, kind: Optional[str] = None) -> HttpResult: ...

    def get_alerts(self, since: str) -> HttpResult: ...


def _section(result: HttpResult, name: str) -> Dict[str, Any]:
    value = (result.body or {}).get(name)
    return value if isinstance(value, dict) else {}


def _notify_once(state: DayState, notifier: Notifier, log: JsonLog, key: str, text: str) -> bool:
    """날짜당 1회. 키는 상태 파일의 `sent`에 남아 같은 날 다시 보내지 않는다.
    이미 보냈거나 이번 전송이 성공하면 True. 전송이 실패하면 False(다음 실행이 다시 시도한다)."""
    full_key = f"{state.date}:{key}"
    if full_key in state.sent:
        return True
    if notifier.send(text):
        state.sent[full_key] = state.date
        log.emit("notified", key=key)
        return True
    log.emit("notify_failed", key=key)
    return False


def _server_reachable(state: DayState, notifier: Notifier, log: JsonLog, result: HttpResult) -> bool:
    if result.ok:
        state.counters["unreachable"] = 0
        return True
    count = state.counters.get("unreachable", 0) + 1
    state.counters["unreachable"] = count
    log.emit("server_error", status=result.status, error=result.error, consecutive=count)
    if count >= UNREACHABLE_NOTIFY_AFTER:
        _notify_once(state, notifier, log, "unreachable", with_prefix(f"서버 응답 없음: /internal 조회가 연속 {count}번 실패 ({state.date})", "real"))
    return False


def check_alerts(client: Client, state: DayState, notifier: Notifier, log: JsonLog) -> bool:
    """서버에 닿았으면 True. 닿지 않으면 이번 실행의 나머지 점검을 건너뛴다(실패는 실행당 1번만 센다)."""
    result = client.get_alerts(previous_date(state.date))
    if not _server_reachable(state, notifier, log, result):
        return False
    alerts = (result.body or {}).get("alerts")
    if not isinstance(alerts, list):
        log.emit("alerts_bad_body")
        return True
    new = 0
    for alert in alerts[:MAX_ALERTS_PER_RUN]:
        if not isinstance(alert, dict) or not alert.get("key"):
            continue
        key = "alert:" + str(alert["key"])
        if key in state.sent:
            continue
        if notifier.send(format_alert(alert)):
            state.sent[key] = str(alert.get("date") or state.date)
            new += 1
        else:
            log.emit("notify_failed", key=key)
            break  # 전송 수단이 죽었으면 이번 실행은 여기까지(다음 실행이 이어서 보낸다)
    log.emit("alerts_checked", total=len(alerts), sent=new)
    return True


def check(now: datetime, client: Client, state: DayState, notifier: Notifier, log: JsonLog, config: Dict[str, Any]) -> None:
    date = kst_date(now)
    if state.roll(date):
        log.emit("day_start", date=date)
    if not check_alerts(client, state, notifier, log):
        return

    status = client.get_status(date)
    if not _server_reachable(state, notifier, log, status):
        return

    # 폴러 생존(단일 실패점 감시)
    if at_or_after(now, POLLER_ALIVE_FROM):
        last = parse_iso((status.body or {}).get("last_internal_run_at"))
        if last is None or to_kst(now) - to_kst(last) > POLLER_STALE_AFTER:
            log.emit("poller_stale", last_internal_run_at=last.isoformat() if last else None)
            _notify_once(state, notifier, log, "poller_stale", with_prefix(f"폴러 멈춤 의심: 마지막 내부 잡 호출이 30분 넘게 없음 ({date})", "real"))

    # 06:45 프리플라이트 결과(종류별). 알림이 필요한데 전송이 실패하면 그 종류의 당일 점검 플래그를 남기지 않아 다음 틱에서 다시 시도한다.
    if at_or_after(now, PREFLIGHT_CHECK_FROM):
        for kind in ACCOUNT_KINDS:
            flag = f"preflight_checked_{kind}"
            if state.flag(flag):
                continue
            by_kind = client.get_status(date, kind)
            if not _server_reachable(state, notifier, log, by_kind):
                return
            preflight = _section(by_kind, "preflight")
            failed = int(preflight.get("fail", 0))
            delivered = True
            if failed > 0:
                delivered = _notify_once(
                    state,
                    notifier,
                    log,
                    f"preflight_fail_{kind}",
                    with_prefix(f"06:30 프리플라이트 실패 {failed}건 → 재생 불가 처리 ({date})", kind),
                )
            if delivered:
                state.set_flag(flag)
                log.emit("preflight_checked", kind=kind, ok=int(preflight.get("ok", 0)), fail=failed)

    # 07:15 미발송·재생 불가(종류별)
    if at_or_after(now, DELIVERY_CHECK_AT):
        for kind in ACCOUNT_KINDS:
            flag = f"delivery_checked_{kind}"
            if state.flag(flag):
                continue
            by_kind = client.get_status(date, kind)
            if not _server_reachable(state, notifier, log, by_kind):
                return
            lectures = _section(by_kind, "lectures")
            deliveries = _section(by_kind, "deliveries")
            not_playable = int(deliveries.get("not_playable", 0))
            not_delivered = int(deliveries.get("not_delivered", 0)) if config.get("deliveries_enabled") is True else 0
            delivered = True
            if int(lectures.get("targets", 0)) > 0 and not_playable + not_delivered > 0:
                text = f"07:15 점검: 재생 불가 {not_playable}명, 미발송 {not_delivered}명 ({date})"
                delivered = _notify_once(state, notifier, log, f"delivery_0715_{kind}", with_prefix(text, kind))
                log.emit("check_0715", kind=kind, result="alert", not_playable=not_playable, not_delivered=not_delivered)
            else:
                log.emit("check_0715", kind=kind, result="ok")
            if delivered:
                state.set_flag(flag)


def main(argv: Optional[List[str]] = None, environ: Optional[Dict[str, str]] = None, clock: Optional[Callable[[], datetime]] = None) -> int:
    parser = argparse.ArgumentParser(description="원콜 V2 독립 감시: 한 번 실행 = 한 번 점검")
    parser.add_argument("--config", required=True)
    parser.add_argument("--now", help="고정 시각(ISO 8601, 리허설용)")
    parser.add_argument("--dry-run", action="store_true", help="알림을 보내지 않고 표준 출력에만 찍는다")
    args = parser.parse_args(argv)
    env = dict(os.environ if environ is None else environ)
    fixed = parse_iso(args.now) if args.now else None
    if args.now and fixed is None:
        parser.error("--now must be an ISO 8601 time with an offset")
    now_fn = clock or (lambda: fixed or datetime.now(timezone.utc))
    config = load_config(args.config)
    log = JsonLog("watcher", now_fn)
    try:
        client = client_from_config(config, env)
    except ConfigError as error:
        log.emit("config_error", error=str(error))
        return 2
    notifier = build_notifier(config, env, dry_run=args.dry_run)
    state_dir = str(config.get("state_dir", "/tmp/onecall-v2-ops"))
    with RunLock(os.path.join(state_dir, "watcher.lock")) as acquired:
        if not acquired:
            log.emit("skip_overlap")
            return 0
        state = DayState.load(os.path.join(state_dir, "watcher-state.json"))
        try:
            check(now_fn(), client, state, notifier, log, config)
        finally:
            state.save()
    return 0


if __name__ == "__main__":
    sys.exit(main())
