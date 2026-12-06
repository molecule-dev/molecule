"""Winston-style JSON logging with console, file, stream, and HTTP transports."""

import asyncio
import base64
import json
import sys
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, TextIO
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from molecule_api.bonds.structured_logging import FilteredLogger, split_arguments
from molecule_api.logger import LEVELS, LogLevel, MessageLevel


@dataclass(frozen=True)
class WinstonTransport:
    type: str
    level: LogLevel | None = None
    options: Mapping[str, object] = field(default_factory=dict, repr=False)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class _HttpWriter:
    def __init__(self, options: Mapping[str, object]) -> None:
        scheme = "https" if options.get("ssl") else "http"
        port = options.get("port", 443 if scheme == "https" else 80)
        host = options.get("host", "localhost")
        path = str(options.get("path", "/")).lstrip("/")
        self._url = f"{scheme}://{host}:{port}/{path}"
        self._headers = {
            "Content-Type": "application/json",
            **options.get("headers", {}),
        }
        if isinstance(auth := options.get("auth"), Mapping):
            pair = f"{auth.get('username', '')}:{auth.get('password', '')}"
            self._headers["Authorization"] = (
                f"Basic {base64.b64encode(pair.encode()).decode()}"
            )
        self._executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="molecule-log-http"
        )
        self._opener = build_opener(_NoRedirect())
        self._timeout = float(options.get("timeout", 5))

    def _send(self, line: str) -> None:
        try:
            request = Request(
                self._url, data=line.encode(), headers=self._headers, method="POST"
            )
            with self._opener.open(request, timeout=self._timeout):
                pass
        except (URLError, OSError, ValueError):
            # Logging must not fail the application or emit endpoint credentials.
            return

    def write(self, line: str) -> None:
        self._executor.submit(self._send, line)

    async def close(self) -> None:
        await asyncio.to_thread(self._executor.shutdown, wait=True)


class WinstonLogger(FilteredLogger):
    def __init__(
        self,
        *,
        level: LogLevel = "trace",
        format: Literal["json", "console"] = "json",
        transports: Sequence[WinstonTransport] | None = None,
    ) -> None:
        super().__init__(level)
        self._format = format
        self._transports: list[tuple[LogLevel | None, TextIO | _HttpWriter]] = []
        self._http: list[_HttpWriter] = []
        self._closed = False
        specs = transports if transports is not None else (WinstonTransport("console"),)
        with ExitStack() as files:
            for spec in specs:
                if spec.type == "stream":
                    stream = spec.options.get("stream")
                    if not callable(getattr(stream, "write", None)):
                        raise ValueError(
                            "The Winston stream transport requires a writable stream."
                        )
                    destination = stream
                elif spec.type == "file":
                    destination = files.enter_context(
                        Path(spec.options["filename"]).open(
                            "a", encoding="utf-8", buffering=1
                        )
                    )
                elif spec.type == "http":
                    destination = _HttpWriter(spec.options)
                    self._http.append(destination)
                else:
                    destination = sys.stdout
                self._transports.append((spec.level, destination))
            self._files = files.pop_all()

    @classmethod
    def for_application(cls) -> "WinstonLogger":
        return cls(format="console")

    def _write(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if not self._closed and self.get_level() != "silent" and args:
            self._output(level, args)

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        time = datetime.now(UTC)
        display = "silly" if level == "trace" else level
        message, fields = split_arguments(args)
        record = {
            **fields,
            "timestamp": time.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "level": display,
            "message": message,
        }
        structured = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        suffix = f" {json.dumps(fields, ensure_ascii=False)}" if fields else ""
        console = f"{time.astimezone():%H:%M:%S} {display}: {message}{suffix}"
        for threshold, destination in self._transports:
            if LEVELS[level] < LEVELS[threshold or self.get_level()]:
                continue
            line = (
                structured
                if self._format == "json" or isinstance(destination, _HttpWriter)
                else console
            )
            destination.write(line + "\n")

    async def close(self) -> None:
        self._closed = True
        self._files.close()
        await asyncio.gather(*(writer.close() for writer in self._http))
        self._http.clear()
