"""KST 시각 계산, 날짜별 로컬 상태 파일, 겹침 방지 잠금, 한 줄 JSON 로그.

서버 타이머를 쓰지 않는 설계(설계서 §7)라 폴러·감시는 박스 루틴이 10분마다 한 번씩 실행하는 1회성 프로그램이다.
한 번 실행이 한 틱이고, 프로세스 안에는 무한 루프·재귀가 없다. 같은 날 한 번만 할 일은 상태 파일의 플래그로 기억한다.
"""

from __future__ import annotations

import fcntl
import json
import os
import sys
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, TextIO

KST = timezone(timedelta(hours=9), "KST")


def to_kst(now: datetime) -> datetime:
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    return now.astimezone(KST)


def kst_date(now: datetime) -> str:
    """KST 날짜 'YYYY-MM-DD'(서버 kstDate와 같은 규칙)."""
    return to_kst(now).strftime("%Y-%m-%d")


def kst_at(date: str, hhmm: str) -> datetime:
    """KST 날짜와 'HH:MM'의 시각."""
    day = datetime.strptime(date, "%Y-%m-%d")
    hour, minute = (int(part) for part in hhmm.split(":"))
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=KST)


def at_or_after(now: datetime, hhmm: str) -> bool:
    """그날(KST) 'HH:MM' 이후인가(정각 포함)."""
    return to_kst(now) >= kst_at(kst_date(now), hhmm)


def before(now: datetime, hhmm: str) -> bool:
    return not at_or_after(now, hhmm)


def not_after_minute(now: datetime, hhmm: str) -> bool:
    """그날(KST) 'HH:MM' 분까지인가(정각 분 포함: HH:MM:00~HH:MM:59는 참, HH:MM+1분부터 거짓).

    S5-1 발송 점검의 「12:00까지」를 이 규칙으로 읽는다. 10분 틱이라 11:59에 재생 가능해진 강의는 12:00 점검이 보내야 하고,
    12:01에 재생 가능해진 강의는 다음 틱(12:10)이라 보내지 않는다. 서버 `deliveries/run`도 같은 마감(12:01:00 미만)을 쓴다.
    """
    return to_kst(now) < kst_at(kst_date(now), hhmm) + timedelta(minutes=1)


def previous_date(date: str) -> str:
    return (datetime.strptime(date, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")


def parse_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


@dataclass
class DayState:
    """날짜별 로컬 상태. 날짜가 바뀌면 `flags`·`counters`를 비우고, `sent`(이미 보낸 경보 키)는 최근 며칠 것을 남긴다."""

    path: str
    date: str = ""
    flags: Dict[str, bool] = field(default_factory=dict)
    counters: Dict[str, int] = field(default_factory=dict)
    sent: Dict[str, str] = field(default_factory=dict)  # 경보 키 → 보낸 날짜
    keep_sent_days: int = 3

    @classmethod
    def load(cls, path: str) -> "DayState":
        state = cls(path=path)
        try:
            with open(path, "r", encoding="utf-8") as handle:
                raw = json.load(handle)
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            return state
        if isinstance(raw, dict):
            state.date = str(raw.get("date", ""))
            state.flags = {str(k): bool(v) for k, v in dict(raw.get("flags", {})).items()}
            state.counters = {str(k): int(v) for k, v in dict(raw.get("counters", {})).items()}
            state.sent = {str(k): str(v) for k, v in dict(raw.get("sent", {})).items()}
        return state

    def roll(self, date: str) -> bool:
        """오늘 날짜로 맞춘다. 날짜가 바뀌었으면 True(당일 플래그 초기화)."""
        if self.date == date:
            return False
        self.date = date
        self.flags = {}
        self.counters = {}
        cutoff = datetime.strptime(date, "%Y-%m-%d") - timedelta(days=self.keep_sent_days)
        kept: Dict[str, str] = {}
        for key, day in self.sent.items():
            parsed = _date_or_none(day)
            if parsed is not None and parsed >= cutoff:
                kept[key] = day
        self.sent = kept
        return True

    def flag(self, name: str) -> bool:
        return self.flags.get(name, False)

    def set_flag(self, name: str) -> None:
        self.flags[name] = True

    def save(self) -> None:
        """임시 파일에 쓴 뒤 바꿔치기(도중에 죽어도 반쯤 쓴 파일이 남지 않는다)."""
        directory = os.path.dirname(os.path.abspath(self.path))
        os.makedirs(directory, exist_ok=True)
        payload = {"date": self.date, "flags": self.flags, "counters": self.counters, "sent": self.sent}
        fd, tmp = tempfile.mkstemp(prefix=".state-", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, sort_keys=True)
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise


def _date_or_none(value: str) -> Optional[datetime]:
    try:
        return datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        return None


class RunLock:
    """겹침 방지 잠금. 이전 틱이 아직 돌고 있으면 이번 실행은 아무것도 하지 않고 끝난다(실행이 쌓이지 않는다)."""

    def __init__(self, path: str) -> None:
        self.path = path
        self._handle: Optional[TextIO] = None

    def acquire(self) -> bool:
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        handle = open(self.path, "a+", encoding="utf-8")
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            return False
        self._handle = handle
        return True

    def release(self) -> None:
        if self._handle is not None:
            fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
            self._handle.close()
            self._handle = None

    def __enter__(self) -> bool:
        return self.acquire()

    def __exit__(self, *_exc: Any) -> None:
        self.release()


class JsonLog:
    """한 줄 JSON 로그. 비밀·URL·개인정보는 넣지 않는다. 시험은 `lines`로 순서를 본다."""

    def __init__(self, component: str, clock: Callable[[], datetime], stream: Optional[TextIO] = None) -> None:
        self.component = component
        self.clock = clock
        self.stream = stream if stream is not None else sys.stdout
        self.lines: List[Dict[str, Any]] = []

    def emit(self, event: str, **fields: Any) -> Dict[str, Any]:
        entry: Dict[str, Any] = {"at": to_kst(self.clock()).isoformat(timespec="seconds"), "component": self.component, "event": event}
        entry.update({key: value for key, value in fields.items() if value is not None})
        self.lines.append(entry)
        self.stream.write(json.dumps(entry, ensure_ascii=False, sort_keys=True) + "\n")
        self.stream.flush()
        return entry
