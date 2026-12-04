"""폴러·감시 시험용 가짜 서버(네트워크 없음)와 고정 시계."""

from __future__ import annotations

import os
import sys
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from ops.common.client import HttpResult  # noqa: E402
from ops.common.schedule import kst_at, kst_date, to_kst  # noqa: E402


class FixedClock:
    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now

    def set(self, date: str, hhmm: str) -> None:
        self.now = kst_at(date, hhmm)


def ok(body: Dict[str, Any]) -> HttpResult:
    return HttpResult(ok=True, status=200, body=body)


def http_error(status: int) -> HttpResult:
    return HttpResult(ok=False, status=status, body={"error": "X"}, error=f"http_{status}")


TIMEOUT = HttpResult(ok=False, status=None, body=None, error="timeout")


class FakeServer:
    """서버 계약만 흉내 낸다: lectures/run은 04:00 이후 첫 호출에서 잡을 만들고 호출마다 `per_call`개씩 ready로 만든다."""

    def __init__(self, clock: FixedClock, users: int = 2, per_call: int = 1) -> None:
        self.clock = clock
        self.users = users
        self.per_call = per_call
        self.calls: List[Tuple[str, str, str, Optional[Dict[str, Any]]]] = []  # (KST HH:MM, method, path, body)
        self.jobs: Dict[str, Dict[str, int]] = {}  # date -> counts
        self.playable: Dict[str, int] = {}
        self.preflight: Dict[str, Dict[str, int]] = {}
        self.preflight_by_kind: Dict[str, Dict[str, Dict[str, int]]] = {"real": {}, "test": {}}
        self.not_playable_by_kind: Dict[str, int] = {"real": 0, "test": 0}
        self.not_delivered_by_kind: Dict[str, int] = {"real": 0, "test": 0}
        self.maintenance = False
        self.last_run: Optional[datetime] = None
        self.forced: Dict[str, List[HttpResult]] = {}  # path -> 다음 응답들(앞에서부터)
        self.always_remaining: Dict[str, int] = {}
        self.alerts: List[Dict[str, Any]] = []

    # --- 시험 조작 ---
    def force(self, path: str, *results: HttpResult) -> None:
        self.forced.setdefault(path, []).extend(results)

    def regenerate(self, date: str) -> None:
        """사용자 수동 재생성: ready 하나가 generating으로."""
        counts = self.jobs[date]
        counts["ready"] -= 1
        counts["generating"] += 1

    # --- 클라이언트 인터페이스 ---
    def _hhmm(self) -> str:
        return to_kst(self.clock()).strftime("%H:%M")

    def post_job(self, path: str, body: Optional[Dict[str, Any]] = None) -> HttpResult:
        self.calls.append((self._hhmm(), "POST", path, body))
        self.last_run = self.clock()
        if self.forced.get(path):
            return self.forced[path].pop(0)
        if self.maintenance:
            return http_error(503)
        if path in self.always_remaining:
            return ok({"remaining": self.always_remaining[path], "processed": 1})
        date = kst_date(self.clock())
        if path.endswith("/lectures/run"):
            if date not in self.jobs and self.clock() >= kst_at(date, "04:00"):
                self.jobs[date] = {"pending": self.users, "generating": 0, "ready": 0, "failed": 0}
            counts = self.jobs.get(date)
            if counts is None:
                return ok({"remaining": 0, "processed": 0})
            todo = counts["generating"] + counts["pending"]
            done = min(self.per_call, todo)
            from_generating = min(done, counts["generating"])
            counts["generating"] -= from_generating
            counts["pending"] -= done - from_generating
            counts["ready"] += done
            self.playable[date] = counts["ready"]
            return ok({"remaining": counts["pending"] + counts["generating"], "processed": done})
        if path.endswith("/lectures/preflight"):
            target = (body or {}).get("date", date)
            checked = self.preflight.setdefault(target, {"ok": 0, "fail": 0})
            fresh = self.playable.get(target, 0) - checked["ok"] - checked["fail"]
            checked["ok"] += max(fresh, 0)
            return ok({"remaining": 0, "processed": max(fresh, 0), "failed": 0})
        return ok({"remaining": 0, "processed": 0})

    def _preflight(self, date: str, kind: Optional[str]) -> Dict[str, int]:
        """종류를 지정하면 그 종류의 결과. 종류별 값이 없으면, 예전 날짜별 값은 real에만 둔다."""
        if kind in ("real", "test"):
            specific = self.preflight_by_kind.get(kind, {}).get(date)
            if specific is not None:
                return dict(specific)
            if kind == "test":
                return {"ok": 0, "fail": 0}
        return dict(self.preflight.get(date, {"ok": 0, "fail": 0}))

    def get_status(self, date: str, kind: Optional[str] = None) -> HttpResult:
        self.calls.append((self._hhmm(), "GET", "/internal/status", {"date": date, **({"kind": kind} if kind else {})}))
        counts = self.jobs.get(date, {"pending": 0, "generating": 0, "ready": 0, "failed": 0})
        targets = sum(counts.values())
        kinds = [kind] if kind else ["real", "test"]
        return ok(
            {
                "date": date,
                "maintenance": self.maintenance,
                "last_internal_run_at": self.last_run.isoformat() if self.last_run else None,
                "lectures": {"targets": targets, **counts, "playable": self.playable.get(date, 0)},
                "preflight": self._preflight(date, kind),
                "deliveries": {
                    "delivered": 0,
                    "skipped_no_subscription": 0,
                    "not_delivered": sum(self.not_delivered_by_kind[k] for k in kinds),
                    "not_playable": sum(self.not_playable_by_kind[k] for k in kinds),
                },
                "reviews": {"unreviewed": 0, "stuck_live": 0},
            }
        )

    def get_alerts(self, since: str) -> HttpResult:
        self.calls.append((self._hhmm(), "GET", "/internal/alerts", {"since": since}))
        if self.forced.get("/internal/alerts"):
            return self.forced["/internal/alerts"].pop(0)
        return ok({"alerts": [dict(alert) for alert in self.alerts if alert["date"] >= since]})

    # --- 확인용 ---
    def posts(self, path: str) -> int:
        return sum(1 for call in self.calls if call[1] == "POST" and call[2] == path)
