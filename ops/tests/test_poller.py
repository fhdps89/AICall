"""ops/poller 시험: 연속 30회 상한, 오류·503, 당일 종료와 낮 재구동, 겹침 잠금, 재귀 없음, 고정 시계 리허설."""

from __future__ import annotations

import ast
import io
import json
import os
import tempfile
import unittest
from typing import Any, Dict, List

import fakes  # noqa: F401  (저장소 루트를 sys.path에 넣는다)
from fakes import TIMEOUT, FakeServer, FixedClock, http_error

from ops.common.client import SECRET_HEADER, InternalClient
from ops.common.schedule import DayState, JsonLog, RunLock, kst_at
from ops.poller import run as poller
from ops.poller.run import LECTURES_RUN, MAX_CONSECUTIVE_CALLS, MEDIA_RUN, PREFLIGHT, REVIEWS_RUN, DELIVERIES_RUN
from ops.watcher import run as watcher
from ops.common.notify import MemoryNotifier

DATE = "2026-12-04"


class Harness:
    def __init__(self, hhmm: str = "04:00", users: int = 2, per_call: int = 1, config: Dict[str, Any] | None = None) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = FixedClock(kst_at(DATE, hhmm))
        self.server = FakeServer(self.clock, users=users, per_call=per_call)
        self.state_path = os.path.join(self.tmp.name, "poller-state.json")
        self.out = io.StringIO()
        self.log = JsonLog("poller", self.clock, self.out)
        self.config = config or {}

    def tick(self, date: str = DATE, hhmm: str | None = None) -> None:
        if hhmm is not None:
            self.clock.set(date, hhmm)
        state = DayState.load(self.state_path)
        poller.tick(self.clock(), self.server, state, self.log, self.config)
        state.save()

    def events(self) -> List[str]:
        return [line["event"] for line in self.log.lines]

    def close(self) -> None:
        self.tmp.cleanup()


class DrainTest(unittest.TestCase):
    def test_stops_at_30_consecutive_calls_and_never_makes_a_31st(self) -> None:
        h = Harness()
        h.server.always_remaining[LECTURES_RUN] = 7
        h.tick()
        self.assertEqual(h.server.posts(LECTURES_RUN), MAX_CONSECUTIVE_CALLS)
        self.assertEqual(MAX_CONSECUTIVE_CALLS, 30)
        self.assertIn("job_cap_reached", h.events())
        # 상한에 걸려도 다른 잡은 그 틱에서 그대로 돈다.
        self.assertEqual(h.server.posts(MEDIA_RUN), 1)
        self.assertEqual(h.server.posts(REVIEWS_RUN), 1)
        # 다음 틱에서 다시 30회까지(틱마다 상한이 새로 시작, 상태 파일에 끝났다고 적지 않는다).
        h.tick(hhmm="04:10")
        self.assertEqual(h.server.posts(LECTURES_RUN), 2 * MAX_CONSECUTIVE_CALLS)
        h.close()

    def test_remaining_greater_than_zero_is_called_again_immediately_until_drained(self) -> None:
        h = Harness(users=3, per_call=1)
        h.tick()
        self.assertEqual(h.server.posts(LECTURES_RUN), 3)
        remaining = [line["remaining"] for line in h.log.lines if line["event"] == "job_call" and line["job"] == LECTURES_RUN]
        self.assertEqual(remaining, [2, 1, 0])
        self.assertIn("lectures_day_done", h.events())
        h.close()

    def test_http_error_or_timeout_is_not_repeated_in_the_same_tick(self) -> None:
        for failure in (http_error(500), TIMEOUT):
            h = Harness()
            h.server.force(LECTURES_RUN, failure)
            h.tick()
            self.assertEqual(h.server.posts(LECTURES_RUN), 1, failure.error)
            self.assertIn("job_error", h.events())
            self.assertNotIn("lectures_day_done", h.events())
            # 다른 잡은 그대로, 다음 10분 틱에서 다시 부른다.
            self.assertEqual(h.server.posts(REVIEWS_RUN), 1)
            h.tick(hhmm="04:10")
            self.assertGreater(h.server.posts(LECTURES_RUN), 1)
            self.assertIn("lectures_day_done", h.events())
            h.close()

    def test_maintenance_503_stops_that_job_for_the_tick_and_status_maintenance_skips_everything(self) -> None:
        h = Harness()
        h.server.force(LECTURES_RUN, http_error(503))
        h.tick()
        self.assertEqual(h.server.posts(LECTURES_RUN), 1)
        self.assertIn("job_maintenance", h.events())
        h.server.maintenance = True
        before = len([c for c in h.server.calls if c[1] == "POST"])
        h.tick(hhmm="04:10")
        self.assertEqual(len([c for c in h.server.calls if c[1] == "POST"]), before)
        self.assertIn("maintenance_skip", h.events())
        h.close()

    def test_status_error_ends_the_tick_without_any_job_call(self) -> None:
        h = Harness()
        h.server.get_status = lambda date, kind=None: TIMEOUT  # type: ignore[method-assign]
        h.tick()
        self.assertEqual([c for c in h.server.calls if c[1] == "POST"], [])
        self.assertEqual(h.events()[-1], "status_error")
        h.close()


class ScheduleTest(unittest.TestCase):
    def test_before_0400_only_reviews_run(self) -> None:
        h = Harness(hhmm="03:50")
        h.tick()
        self.assertEqual(h.server.posts(LECTURES_RUN), 0)
        self.assertEqual(h.server.posts(MEDIA_RUN), 0)
        self.assertEqual(h.server.posts(PREFLIGHT), 0)
        self.assertEqual(h.server.posts(REVIEWS_RUN), 1)
        h.close()

    def test_generation_check_ends_for_the_day_once_normal_and_restarts_when_pending_or_generating_appears(self) -> None:
        h = Harness()
        h.tick()
        first = h.server.posts(LECTURES_RUN)
        h.tick(hhmm="04:10")
        h.tick(hhmm="10:00")
        self.assertEqual(h.server.posts(LECTURES_RUN), first)  # 당일 점검 종료
        # 낮에 수동 재생성으로 generating이 생기면 다음 틱이 다시 부른다(데드락 방지).
        h.server.regenerate(DATE)
        h.tick(hhmm="13:00")
        self.assertEqual(h.server.posts(LECTURES_RUN), first + 1)
        self.assertIn("lectures_rerun", h.events())
        self.assertEqual(h.server.jobs[DATE]["generating"], 0)
        h.tick(hhmm="13:10")
        self.assertEqual(h.server.posts(LECTURES_RUN), first + 1)
        h.close()

    def test_preflight_runs_from_0630_with_the_date_and_ends_for_the_day(self) -> None:
        h = Harness()
        h.tick()
        h.tick(hhmm="06:20")
        self.assertEqual(h.server.posts(PREFLIGHT), 0)
        h.tick(hhmm="06:30")
        self.assertEqual(h.server.posts(PREFLIGHT), 1)
        self.assertEqual([c[3] for c in h.server.calls if c[2] == PREFLIGHT], [{"date": DATE}])
        self.assertIn("preflight_day_done", h.events())
        h.tick(hhmm="06:40")
        self.assertEqual(h.server.posts(PREFLIGHT), 1)
        h.close()

    def test_preflight_keeps_checking_while_generation_is_not_done(self) -> None:
        h = Harness()
        h.server.force(LECTURES_RUN, *[http_error(500)] * 3)
        h.tick(hhmm="06:30")
        h.tick(hhmm="06:40")
        self.assertEqual(h.server.posts(PREFLIGHT), 2)
        self.assertNotIn("preflight_day_done", h.events())
        h.tick(hhmm="06:50")
        h.tick(hhmm="07:00")
        self.assertIn("lectures_day_done", h.events())
        self.assertIn("preflight_day_done", h.events())
        h.tick(hhmm="07:10")
        self.assertEqual(h.server.posts(PREFLIGHT), 4)
        h.close()

    def test_deliveries_are_off_until_enabled_and_only_from_0700_through_the_1200_check(self) -> None:
        """S5-1에서 바뀐 기대: 「12:00까지」는 12:00 정각 점검을 포함한다(예전 시험은 12:00 정각 호출 없음이었다).

        10분 틱이라 11:59에 재생 가능해진 강의(수용 5 「11:59 재생 가능은 발송」)를 보낼 수 있는 점검은 12:00 틱뿐이다.
        12:01부터는 부르지 않는다(「12:00 뒤에는 보내지 않음」, 서버도 12:01:00부터 보내지 않는다).
        """
        h = Harness()
        h.tick()
        h.tick(hhmm="07:00")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 0)
        h.close()
        h = Harness(config={"deliveries_enabled": True})
        h.server.not_delivered_by_kind["real"] = 1
        h.tick()
        h.tick(hhmm="06:50")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 0)
        h.tick(hhmm="07:00")
        h.tick(hhmm="11:50")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 2)
        h.tick(hhmm="12:00")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 3)
        h.tick(hhmm="12:01")
        h.tick(hhmm="12:10")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 3)
        h.close()

    def test_late_playable_lectures_are_still_checked_every_tick_until_1200(self) -> None:
        """미발송 0·생성 점검 끝이어도 당일 종료하지 않는다. 07:05에 재생 가능해진 강의는 07:10 틱이, 11:59는 12:00 틱이 보낸다(수용 5)."""
        h = Harness(config={"deliveries_enabled": True})
        h.tick(hhmm="04:00")
        self.assertIn("lectures_day_done", h.events())
        for hhmm in ("07:00", "07:10", "07:20", "11:50", "12:00"):
            h.tick(hhmm=hhmm)
        calls = [call[0] for call in h.server.calls if call[2] == DELIVERIES_RUN]
        self.assertEqual(calls, ["07:00", "07:10", "07:20", "11:50", "12:00"])
        self.assertNotIn("deliveries_day_done", h.events())
        h.close()

    def test_deliveries_remaining_is_drained_in_the_same_tick_but_errors_wait_for_the_next(self) -> None:
        h = Harness(hhmm="07:00", config={"deliveries_enabled": True})
        h.server.force(DELIVERIES_RUN, fakes.ok({"remaining": 2, "processed": 1, "sent": 1, "skipped": 0}), fakes.ok({"remaining": 0, "processed": 2, "sent": 2, "skipped": 0}))
        h.tick()
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 2)
        h.server.force(DELIVERIES_RUN, http_error(500))
        h.tick(hhmm="07:10")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 3)
        h.tick(hhmm="07:20")
        self.assertEqual(h.server.posts(DELIVERIES_RUN), 4)
        h.close()

    def test_a_new_kst_day_resets_the_daily_flags(self) -> None:
        h = Harness()
        h.tick(hhmm="23:50")
        self.assertIn("lectures_day_done", h.events())
        day_two = "2026-12-05"
        h.tick(date=day_two, hhmm="00:00")
        state = DayState.load(h.state_path)
        self.assertEqual(state.date, day_two)
        self.assertFalse(state.flag("lectures_done"))
        h.tick(date=day_two, hhmm="04:00")
        self.assertIn(day_two, h.server.jobs)
        self.assertTrue(DayState.load(h.state_path).flag("lectures_done"))
        h.close()


class SafetyTest(unittest.TestCase):
    def test_overlapping_run_is_skipped_by_the_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config_path = os.path.join(tmp, "config.json")
            with open(config_path, "w", encoding="utf-8") as handle:
                json.dump({"base_url_env": "X_URL", "secret_env": "X_SECRET", "state_dir": tmp}, handle)
            holder = RunLock(os.path.join(tmp, "poller.lock"))
            self.assertTrue(holder.acquire())
            self.assertFalse(RunLock(os.path.join(tmp, "poller.lock")).acquire())
            buffer = io.StringIO()
            import contextlib

            with contextlib.redirect_stdout(buffer):
                code = poller.main(["--config", config_path, "--now", "2026-12-04T04:00:00+09:00"], {"X_URL": "http://127.0.0.1:9", "X_SECRET": "s" * 40})
            self.assertEqual(code, 0)
            self.assertIn('"event": "skip_overlap"', buffer.getvalue())
            holder.release()
            again = RunLock(os.path.join(tmp, "poller.lock"))
            self.assertTrue(again.acquire())
            again.release()

    def test_no_recursion_and_no_unbounded_loop_in_poller_or_watcher(self) -> None:
        for module in (poller, watcher):
            with open(str(module.__file__), encoding="utf-8") as handle:
                source = handle.read()
            tree = ast.parse(source)
            for node in ast.walk(tree):
                self.assertNotIsInstance(node, ast.While, f"{module.__name__}: while loop")
                if isinstance(node, ast.FunctionDef):
                    called = {n.func.id for n in ast.walk(node) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
                    self.assertNotIn(node.name, called, f"{module.__name__}.{node.name} calls itself")

    def test_client_sends_the_secret_header_once_and_never_shows_it(self) -> None:
        sent: List[Dict[str, Any]] = []
        secret = "S" * 40

        def transport(method: str, url: str, headers: Dict[str, str], body: Any, timeout: float):
            sent.append({"method": method, "url": url, "headers": dict(headers), "body": body, "timeout": timeout})
            raise TimeoutError()

        client = InternalClient("https://example.test/", secret, transport=transport)
        result = client.post_job(LECTURES_RUN)
        self.assertEqual((result.ok, result.error), (False, "timeout"))
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["headers"][SECRET_HEADER], secret)
        self.assertEqual(sent[0]["url"], "https://example.test/internal/jobs/lectures/run")
        self.assertEqual(sent[0]["timeout"], 270.0)
        self.assertNotIn(secret, repr(client))
        with self.assertRaises(ValueError):
            client.post_job("/internal/status")

    def test_client_maps_http_status(self) -> None:
        client = InternalClient("https://example.test", "s" * 40, transport=lambda *a: (503, b'{"error":"MAINTENANCE"}'))
        result = client.post_job(LECTURES_RUN)
        self.assertTrue(result.maintenance)
        self.assertEqual(result.error, "http_503")
        client = InternalClient("https://example.test", "s" * 40, transport=lambda *a: (200, b'{"remaining":2,"processed":1}'))
        self.assertEqual(client.post_job(LECTURES_RUN).number("remaining"), 2)

    def test_example_config_holds_only_names(self) -> None:
        path = os.path.join(fakes.REPO_ROOT, "ops", "config.example.json")
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        config = json.loads(text)
        self.assertEqual(config["base_url_env"], "ONECALL_V2_BASE_URL")
        self.assertEqual(config["secret_env"], "ONCALL_V2_INTERNAL_SECRET")
        for forbidden in ("https://", "http://", "bot", "token", "api.telegram"):
            self.assertNotIn(forbidden, text.lower().replace("notify_command_env", ""), forbidden)


REHEARSAL_EXPECTED = [
    # (시각, 구성 요소, 사건, 잡)
    ("04:00", "poller", "day_start", None),
    ("04:00", "poller", "job_call", LECTURES_RUN),
    ("04:00", "poller", "job_call", LECTURES_RUN),
    ("04:00", "poller", "lectures_day_done", None),
    ("04:00", "poller", "job_call", MEDIA_RUN),
    ("04:00", "poller", "job_call", REVIEWS_RUN),
    ("06:30", "poller", "job_call", MEDIA_RUN),
    ("06:30", "poller", "job_call", PREFLIGHT),
    ("06:30", "poller", "preflight_day_done", None),
    ("06:30", "poller", "job_call", REVIEWS_RUN),
    # 10분 틱은 계속 돈다(생성·프리플라이트는 당일 종료라 부르지 않는다). 06:40~07:00 틱은 같은 모양이라 줄였다.
    ("07:10", "poller", "job_call", MEDIA_RUN),
    ("07:10", "poller", "job_call", REVIEWS_RUN),
    ("07:15", "watcher", "day_start", None),
    ("07:15", "watcher", "alerts_checked", None),
    ("07:15", "watcher", "preflight_checked", None),
    ("07:15", "watcher", "preflight_checked", None),
    ("07:15", "watcher", "check_0715", None),
    ("07:15", "watcher", "check_0715", None),
]


def run_rehearsal(stream: io.StringIO) -> List[Dict[str, Any]]:
    """고정 시계 리허설: 04:00 생성 → 06:30 프리플라이트 → 07:15 점검. 로그 줄을 돌려준다."""
    with tempfile.TemporaryDirectory() as tmp:
        clock = FixedClock(kst_at(DATE, "04:00"))
        server = FakeServer(clock, users=2, per_call=1)
        plog = JsonLog("poller", clock, stream)
        wlog = JsonLog("watcher", clock, stream)
        for hhmm in ("04:00", "06:30", "07:10"):
            clock.set(DATE, hhmm)
            state = DayState.load(os.path.join(tmp, "poller.json"))
            poller.tick(clock(), server, state, plog, {})
            state.save()
        clock.set(DATE, "07:15")
        wstate = DayState.load(os.path.join(tmp, "watcher.json"))
        notifier = MemoryNotifier()
        watcher.check(clock(), server, wstate, notifier, wlog, {})
        wstate.save()
        assert notifier.sent == [], notifier.sent
        return plog.lines + wlog.lines


class RehearsalTest(unittest.TestCase):
    def test_fixed_clock_rehearsal_log_matches_the_expected_order(self) -> None:
        stream = io.StringIO()
        lines = run_rehearsal(stream)
        got = [(line["at"][11:16], line["component"], line["event"], line.get("job")) for line in lines]
        self.assertEqual(got, REHEARSAL_EXPECTED)
        # 07:15 점검은 real·test 모두 정상.
        checks = [line for line in lines if line["event"] == "check_0715"]
        self.assertEqual([(c["kind"], c["result"]) for c in checks], [("real", "ok"), ("test", "ok")])
        # 로그는 한 줄 JSON이고 비밀·주소가 없다.
        for raw in stream.getvalue().splitlines():
            json.loads(raw)
            self.assertNotIn("http", raw)
        out = os.environ.get("ONECALL_REHEARSAL_LOG")
        if out:
            with open(out, "w", encoding="utf-8") as handle:
                handle.write(stream.getvalue())


if __name__ == "__main__":
    unittest.main()
