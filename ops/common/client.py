"""`/internal/*` 호출 클라이언트(§5.2 공통 계약).

- 헤더 `X-Internal-Secret`. 비밀 값은 로그·예외 메시지·repr 어디에도 쓰지 않는다.
- 한 요청은 한 번만 보낸다(재시도 없음). HTTP 오류·타임아웃은 결과로 돌려주고, 같은 틱에서 다시 부를지는 호출 쪽이 정한다(폴러는 다음 10분 틱).
- 서버 run POST의 시간 예산이 240초라 기본 타임아웃은 그보다 넉넉한 270초다.
"""

from __future__ import annotations

import json
import socket
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional, Tuple

SECRET_HEADER = "X-Internal-Secret"
DEFAULT_TIMEOUT_SEC = 270.0
MAX_BODY_BYTES = 1_000_000

# (method, url, headers, body) -> (status, body bytes). 네트워크 오류는 예외로 던진다.
Transport = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, bytes]]


@dataclass
class HttpResult:
    ok: bool
    status: Optional[int]
    body: Optional[Dict[str, Any]]
    error: Optional[str] = None  # 'http_<status>' | 'timeout' | 'network' | 'bad_json'

    @property
    def maintenance(self) -> bool:
        return self.status == 503

    def number(self, name: str) -> int:
        value = (self.body or {}).get(name)
        return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


def urllib_transport(method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float) -> Tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (설정된 서버 주소만)
            return response.status, response.read(MAX_BODY_BYTES)
    except urllib.error.HTTPError as error:
        return error.code, error.read(MAX_BODY_BYTES) if error.fp is not None else b""


class InternalClient:
    def __init__(self, base_url: str, secret: str, timeout_sec: float = DEFAULT_TIMEOUT_SEC, transport: Optional[Transport] = None) -> None:
        if not base_url.startswith(("https://", "http://")):
            raise ValueError("base_url must be an http(s) URL")
        if not secret:
            raise ValueError("internal secret is empty")
        self._base = base_url.rstrip("/")
        self._secret = secret
        self._timeout = timeout_sec
        self._transport = transport or urllib_transport

    def __repr__(self) -> str:  # 비밀을 드러내지 않는다
        return "InternalClient(<configured>)"

    def post_job(self, path: str, body: Optional[Dict[str, Any]] = None) -> HttpResult:
        if not path.startswith("/internal/jobs/"):
            raise ValueError("post_job only calls /internal/jobs/*")
        return self._send("POST", path, body if body is not None else {})

    def get_status(self, date: str, kind: Optional[str] = None) -> HttpResult:
        query = {"date": date, **({"kind": kind} if kind else {})}
        return self._send("GET", "/internal/status?" + urllib.parse.urlencode(query), None)

    def get_alerts(self, since: str) -> HttpResult:
        return self._send("GET", "/internal/alerts?" + urllib.parse.urlencode({"since": since}), None)

    def _send(self, method: str, path: str, body: Optional[Dict[str, Any]]) -> HttpResult:
        headers = {SECRET_HEADER: self._secret, "Accept": "application/json"}
        payload: Optional[bytes] = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode("utf-8")
        try:
            status, raw = self._transport(method, self._base + path, headers, payload, self._timeout)
        except (socket.timeout, TimeoutError):
            return HttpResult(ok=False, status=None, body=None, error="timeout")
        except (urllib.error.URLError, OSError, ConnectionError):
            return HttpResult(ok=False, status=None, body=None, error="network")
        parsed: Optional[Dict[str, Any]] = None
        if raw:
            try:
                value = json.loads(raw.decode("utf-8"))
                parsed = value if isinstance(value, dict) else None
            except (UnicodeDecodeError, json.JSONDecodeError):
                return HttpResult(ok=False, status=status, body=None, error="bad_json")
        if 200 <= status < 300:
            return HttpResult(ok=True, status=status, body=parsed or {})
        return HttpResult(ok=False, status=status, body=parsed, error=f"http_{status}")


class ConfigError(Exception):
    pass


def load_config(path: str) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as handle:
        value = json.load(handle)
    if not isinstance(value, dict):
        raise ConfigError("config must be a JSON object")
    return value


def client_from_config(config: Dict[str, Any], environ: Dict[str, str] | Any) -> InternalClient:
    """설정 파일에는 환경 변수 「이름」만 있다. 주소·비밀 값은 실행 환경에서 읽는다."""
    base_env = str(config.get("base_url_env", ""))
    secret_env = str(config.get("secret_env", ""))
    base_url = environ.get(base_env, "") if base_env else ""
    secret = environ.get(secret_env, "") if secret_env else ""
    if not base_url or not secret:
        raise ConfigError(f"set {base_env or 'base_url_env'} and {secret_env or 'secret_env'} in the environment")
    return InternalClient(base_url, secret, float(config.get("request_timeout_sec", DEFAULT_TIMEOUT_SEC)))
