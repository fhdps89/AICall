"""ops/watcher 시험: 경보 1회 전송(로컬 상태), 「[TEST]」 머리말, 07:15 날짜당 1회, 정상이면 당일 종료, 날짜 경계, 전송 실패 재시도."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
from typing import Any, Dict, List

import fakes  # noqa: F401
from fakes import TIMEOUT, FakeServer, FixedClock

from ops.common.notify import TEST_PREFIX, MemoryNotifier, format_alert
from ops.common.schedule import DayState, JsonLog, kst_at
from ops.watcher import run as watcher

DATE = "2026-12-04"


def alert(code: str, kind: str = "real", date: str = DATE, detail: str = "uid=abcd1234 count=1") -> Dict[str, Any]:
    key = f"{date}_TEST_{code}" if kind == "test" else f"{date}_{code}"
    return {"key": key, "date": date, "code": code, "account_kind": kind, "detail": detail, "created_at": f"{date}T00:00:00.000Z"}


class Harness:
    def __init__(self, hhmm: str = "07:15", config: Dict[str, Any] | None = None) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = FixedClock(kst_at(DATE, hhmm))
        self.server = FakeServer(self.clock)
        self.server.last_run = self.clock()
        self.notifier = MemoryNotifier()
        self.log = JsonLog("watcher", self.clock, io.StringIO())
        self.state_path = os.path.join(self.tmp.name, "watcher-state.json")
        self.config = config or {}

    def run(self, hhmm: str | None = None, date: str = DATE, poller_alive: bool = True) -> None:
        if hhmm is not None:
            self.clock.set(date, hhmm)
        if poller_alive:
            self.server.last_run = self.clock()
        state = DayState.load(self.state_path)  # 매 실행이 새 프로세스인 것처럼 파일에서 읽는다
        watcher.check(self.clock(), self.server, state, self.notifier, self.log, self.config)
        state.save()

    def with_lectures(self, users: int = 2) -> None:
        self.server.jobs[DATE] = {"pending": 0, "generating": 0, "ready": users, "failed": 0}
        self.server.playable[DATE] = users

    def events(self, name: str) -> List[Dict[str, Any]]:
        return [line for line in self.log.lines if line["event"] == name]

    def close(self) -> None:
        self.tmp.cleanup()


class AlertRelayTest(unittest.TestCase):
    def test_each_alert_is_sent_once_even_when_the_server_returns_it_again(self) -> None:
        h = Harness(hhmm="05:00")
        h.server.alerts = [alert("LECTURE_FAILED")]
        h.run()
        h.run(hhmm="05:10")
        h.run(hhmm="05:20")
        self.assertEqual(len(h.notifier.sent), 1)
        self.assertIn("LECTURE_FAILED", h.notifier.sent[0])
        self.assertFalse(h.notifier.sent[0].startswith(TEST_PREFIX))
        h.close()

    def test_test_account_alerts_carry_the_TEST_prefix(self) -> None:
        h = Harness(hhmm="05:00")
        h.server.alerts = [alert("LECTURE_FAILED", "test"), alert("LECTURE_FAILED", "real")]
        h.run()
        self.assertEqual(len(h.notifier.sent), 2)
        self.assertTrue(h.notifier.sent[0].startswith("[TEST] "))
        self.assertFalse(h.notifier.sent[1].startswith("[TEST]"))
        self.assertTrue(format_alert(alert("QUOTA_90", "test")).startswith("[TEST] [원콜 V2]"))
        h.close()

    def test_a_failed_send_is_not_recorded_and_is_retried_on_the_next_run_only(self) -> None:
        h = Harness(hhmm="05:00")
        h.server.alerts = [alert("DRIVE_VERIFY_FAILED"), alert("QUOTA_90")]
        h.notifier.fail_next = 1
        h.run()
        self.assertEqual(h.notifier.sent, [])  # 첫 전송 실패 → 그 실행은 멈춘다(같은 실행에서 반복하지 않는다)
        h.run(hhmm="05:10")
        self.assertEqual(len(h.notifier.sent), 2)
        h.run(hhmm="05:20")
        self.assertEqual(len(h.notifier.sent), 2)
        h.close()


class DeliveryCheckTest(unittest.TestCase):
    def test_no_delivery_check_before_0715(self) -> None:
        h = Harness(hhmm="07:10")
        h.with_lectures()
        h.server.not_playable_by_kind["real"] = 1
        h.run()
        self.assertEqual(h.events("check_0715"), [])
        self.assertEqual(h.notifier.sent, [])
        h.close()

    def test_unplayable_at_0715_alerts_once_per_date_and_kind_with_TEST_for_test_accounts(self) -> None:
        h = Harness()
        h.with_lectures()
        h.server.not_playable_by_kind["real"] = 1
        h.server.not_playable_by_kind["test"] = 2
        h.run()
        h.run(hhmm="07:25")
        h.run(hhmm="09:00")
        self.assertEqual(len(h.notifier.sent), 2)
        real, test = h.notifier.sent
        self.assertIn("재생 불가 1명", real)
        self.assertFalse(real.startswith("[TEST]"))
        self.assertTrue(test.startswith("[TEST] "))
        self.assertIn("재생 불가 2명", test)
        # 07:15 점검은 그날 한 번(종류별)만 돈다.
        self.assertEqual(len(h.events("check_0715")), 2)
        h.close()

    def test_a_normal_0715_check_sends_nothing_and_ends_for_the_day(self) -> None:
        h = Harness()
        h.with_lectures()
        h.run()
        self.assertEqual(h.notifier.sent, [])
        self.assertEqual([(c["kind"], c["result"]) for c in h.events("check_0715")], [("real", "ok"), ("test", "ok")])
        # 나중에 문제가 생겨도 07:15 점검은 이미 끝났다(경보 경로 `ops_alerts`가 따로 맡는다).
        h.server.not_playable_by_kind["real"] = 1
        h.run(hhmm="07:25")
        self.assertEqual(h.notifier.sent, [])
        self.assertEqual(len(h.events("check_0715")), 2)
        h.close()

    def test_not_delivered_counts_only_after_deliveries_are_enabled(self) -> None:
        h = Harness()
        h.with_lectures()
        h.server.not_delivered_by_kind["real"] = 2
        h.run()
        self.assertEqual(h.notifier.sent, [])
        h.close()
        h = Harness(config={"deliveries_enabled": True})
        h.with_lectures()
        h.server.not_delivered_by_kind["real"] = 2
        h.run()
        self.assertEqual(len(h.notifier.sent), 1)
        self.assertIn("미발송 2명", h.notifier.sent[0])
        h.close()

    def test_not_delivered_at_0715_alerts_once_per_kind_with_TEST_prefix_and_later_changes_do_not_alert(self) -> None:
        """S5-1 수용 3·5: 07:15 시점 상태만 본다. 미발송(no_subscription 제외 값)이 있으면 종류별 날짜당 1회, test는 「[TEST]」."""
        h = Harness(config={"deliveries_enabled": True})
        h.with_lectures()
        h.server.not_delivered_by_kind["test"] = 1
        h.run()
        self.assertEqual(len(h.notifier.sent), 1)
        self.assertTrue(h.notifier.sent[0].startswith("[TEST] "))
        self.assertIn("미발송 1명", h.notifier.sent[0])
        # 그 뒤 늦게 보내졌든 새 미발송이 생겼든 07:15 점검은 다시 돌지 않는다.
        h.server.not_delivered_by_kind["test"] = 0
        h.server.not_delivered_by_kind["real"] = 3
        h.run(hhmm="07:25")
        h.run(hhmm="11:00")
        self.assertEqual(len(h.notifier.sent), 1)
        h.close()

    def test_skipped_no_subscription_is_not_a_0715_miss(self) -> None:
        """구독이 없어 건너뛴 사용자는 상태의 `not_delivered`가 아니라 `skipped_no_subscription`에만 든다 → 07:15 알림 없음."""
        h = Harness(config={"deliveries_enabled": True})
        h.with_lectures()
        original = h.server.get_status

        def with_skipped(date: str, kind: Any = None) -> Any:
            result = original(date, kind)
            result.body["deliveries"]["skipped_no_subscription"] = 2
            return result

        h.server.get_status = with_skipped  # type: ignore[method-assign]
        h.run()
        self.assertEqual(h.notifier.sent, [])
        self.assertEqual([(c["kind"], c["result"]) for c in h.events("check_0715")], [("real", "ok"), ("test", "ok")])
        h.close()

    def test_no_lecture_jobs_means_nothing_to_check(self) -> None:
        h = Harness()
        h.server.not_playable_by_kind["real"] = 0
        h.run()
        self.assertEqual(h.notifier.sent, [])
        h.close()

    def test_status_failure_at_0715_retries_on_the_next_run(self) -> None:
        h = Harness()
        h.with_lectures()
        h.server.not_playable_by_kind["real"] = 1
        real_status = h.server.get_status
        h.server.get_status = lambda date, kind=None: TIMEOUT  # type: ignore[method-assign]
        h.run()
        self.assertEqual(h.notifier.sent, [])
        h.server.get_status = real_status  # type: ignore[method-assign]
        h.run(hhmm="07:25")
        self.assertEqual(len(h.notifier.sent), 1)
        h.close()


class LivenessAndBoundaryTest(unittest.TestCase):
    def test_poller_stale_for_more_than_30_minutes_alerts_once_per_date(self) -> None:
        h = Harness(hhmm="05:00")
        h.server.last_run = kst_at(DATE, "04:20")
        h.run(poller_alive=False)
        h.run(hhmm="05:10", poller_alive=False)
        self.assertEqual([text for text in h.notifier.sent if "폴러 멈춤" in text], [h.notifier.sent[0]])
        self.assertEqual(len(h.notifier.sent), 1)
        h.close()

    def test_unreachable_server_alerts_once_after_three_consecutive_failures(self) -> None:
        h = Harness(hhmm="05:00")
        h.server.get_status = lambda date, kind=None: TIMEOUT  # type: ignore[method-assign]
        h.server.force("/internal/alerts", *[TIMEOUT] * 10)
        h.run(hhmm="05:00")
        h.run(hhmm="05:10")
        self.assertEqual(h.notifier.sent, [])  # 실패는 실행당 1번만 센다
        for hhmm in ("05:20", "05:30", "05:40"):
            h.run(hhmm=hhmm)
        self.assertEqual(len(h.notifier.sent), 1)
        self.assertIn("서버 응답 없음", h.notifier.sent[0])
        h.close()

    def test_date_boundary_resets_daily_checks_but_does_not_resend_yesterdays_alerts(self) -> None:
        h = Harness(hhmm="23:50")
        h.with_lectures()
        h.server.not_playable_by_kind["real"] = 1
        h.server.alerts = [alert("LECTURE_FAILED")]
        h.run()
        self.assertEqual(len(h.notifier.sent), 2)  # 경보 1 + 07:15 점검 1
        day_two = "2026-12-05"
        h.run(date=day_two, hhmm="00:00")
        self.assertEqual(len(h.notifier.sent), 2)  # 어제 경보(since=어제)는 다시 보내지 않는다
        state = DayState.load(h.state_path)
        self.assertEqual(state.date, day_two)
        self.assertFalse(state.flag("delivery_checked_real"))
        h.server.jobs[day_two] = {"pending": 0, "generating": 0, "ready": 1, "failed": 0}
        h.run(date=day_two, hhmm="07:15")
        self.assertEqual(len(h.notifier.sent), 3)
        self.assertIn(day_two, h.notifier.sent[2])
        h.close()

    def test_failed_0715_send_is_retried_on_the_next_run(self) -> None:
        h = Harness()
        h.with_lectures()
        h.server.not_playable_by_kind["real"] = 1
        h.notifier.fail_next = 1
        h.run()
        self.assertEqual(h.notifier.sent, [])
        state = DayState.load(h.state_path)
        self.assertFalse(state.flag("delivery_checked_real"))
        h.run(hhmm="07:25")
        self.assertEqual(len([text for text in h.notifier.sent if "재생 불가 1명" in text]), 1)
        state = DayState.load(h.state_path)
        self.assertTrue(state.flag("delivery_checked_real"))
        h.run(hhmm="07:35")
        self.assertEqual(len([text for text in h.notifier.sent if "재생 불가 1명" in text]), 1)
        h.close()

    def test_failed_0645_preflight_send_is_retried_on_the_next_run(self) -> None:
        h = Harness(hhmm="06:45")
        h.server.preflight[DATE] = {"ok": 0, "fail": 1}
        h.notifier.fail_next = 1
        h.run()
        self.assertEqual(h.notifier.sent, [])
        state = DayState.load(h.state_path)
        self.assertFalse(state.flag("preflight_checked_real"))
        h.run(hhmm="06:55")
        self.assertEqual(len([text for text in h.notifier.sent if "프리플라이트 실패 1건" in text]), 1)
        state = DayState.load(h.state_path)
        self.assertTrue(state.flag("preflight_checked_real"))
        self.assertTrue(state.flag("preflight_checked_test"))
        h.close()

    def test_0645_test_only_preflight_failure_uses_test_prefix(self) -> None:
        h = Harness(hhmm="06:45")
        h.server.preflight_by_kind["test"][DATE] = {"ok": 0, "fail": 1}
        h.run()
        fails = [text for text in h.notifier.sent if "프리플라이트 실패 1건" in text]
        self.assertEqual(len(fails), 1)
        self.assertTrue(fails[0].startswith("[TEST] "))
        state = DayState.load(h.state_path)
        self.assertTrue(state.flag("preflight_checked_real"))
        self.assertTrue(state.flag("preflight_checked_test"))
        h.run(hhmm="06:55")
        self.assertEqual(len([text for text in h.notifier.sent if "프리플라이트 실패 1건" in text]), 1)
        h.close()



if __name__ == "__main__":
    unittest.main()
