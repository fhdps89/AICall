"""운영자 알림 인터페이스. 실제 전송 수단(텔레그램 등)의 토큰·웹훅 주소는 저장소에 두지 않는다.

운영에서는 환경 변수(이름은 설정 파일의 `notify_command_env`)에 박스의 전송 명령을 넣고, 이 모듈은 그 명령의 표준 입력으로 본문만 넘긴다.
설정이 없으면 표준 출력으로만 찍는다(전송 안 함, 리허설·시험용).
"""

from __future__ import annotations

import os
import shlex
import subprocess
import sys
from typing import Any, Dict, List, Mapping, Optional, Protocol, TextIO

TEST_PREFIX = "[TEST]"
APP_TAG = "[원콜 V2]"
SEND_TIMEOUT_SEC = 30


class Notifier(Protocol):
    def send(self, text: str) -> bool:
        """보냈으면 True. 실패하면 False(호출 쪽이 「보냄」으로 기록하지 않아 다음 틱에 다시 보낸다)."""
        ...


class StdoutNotifier:
    """전송 없이 표준 출력에만 찍는다."""

    def __init__(self, stream: Optional[TextIO] = None) -> None:
        self.stream = stream if stream is not None else sys.stdout

    def send(self, text: str) -> bool:
        self.stream.write("NOTIFY(dry-run) " + text + "\n")
        return True


class MemoryNotifier:
    """시험용. 보낸 본문을 모은다. `fail_next`만큼 실패를 흉내 낸다."""

    def __init__(self) -> None:
        self.sent: List[str] = []
        self.fail_next = 0

    def send(self, text: str) -> bool:
        if self.fail_next > 0:
            self.fail_next -= 1
            return False
        self.sent.append(text)
        return True


class CommandNotifier:
    """박스의 전송 명령을 실행하고 본문을 표준 입력으로 넘긴다. 명령·토큰은 환경 변수에만 있다."""

    def __init__(self, argv: List[str]) -> None:
        if not argv:
            raise ValueError("notify command is empty")
        self.argv = argv

    def __repr__(self) -> str:
        return "CommandNotifier(<configured>)"

    def send(self, text: str) -> bool:
        try:
            completed = subprocess.run(self.argv, input=text.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=SEND_TIMEOUT_SEC, check=False)
        except (OSError, subprocess.SubprocessError):
            return False
        return completed.returncode == 0


def build_notifier(config: Mapping[str, Any], environ: Mapping[str, str], dry_run: bool = False) -> Notifier:
    if dry_run:
        return StdoutNotifier()
    env_name = str(config.get("notify_command_env", ""))
    command = environ.get(env_name, "") if env_name else ""
    if not command:
        return StdoutNotifier()
    return CommandNotifier(shlex.split(command))


def with_prefix(text: str, account_kind: str) -> str:
    """test 계정 경보는 「[TEST]」 머리말(S4~S6)."""
    base = f"{APP_TAG} {text}"
    return f"{TEST_PREFIX} {base}" if account_kind == "test" else base


def format_alert(alert: Dict[str, Any]) -> str:
    """`GET /internal/alerts`의 한 건을 알림 본문으로. detail에는 서버가 이미 PII를 뺀 값(uid 해시·건수·사유 코드)만 있다."""
    text = f"경보 {alert.get('code', '?')} ({alert.get('date', '?')}) {alert.get('detail', '')}".strip()
    return with_prefix(text, str(alert.get("account_kind", "real")))


def environ() -> Mapping[str, str]:
    return os.environ
