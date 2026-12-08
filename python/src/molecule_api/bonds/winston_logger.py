"""Winston-style JSON logging with console, file, stream, and HTTP transports."""

import asyncio
import base64
import gzip
import json
import os
import shutil
import sys
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock, Timer, current_thread
from typing import Literal, TextIO
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from molecule_api.bonds.structured_logging import (
    FilteredLogger,
    color_log_text,
    format_log_message,
    safe_value,
)
from molecule_api.logger import LEVELS, LogLevel, MessageLevel

_COLORS = {"trace": 35, "debug": 34, "info": 32, "warn": 33, "error": 31}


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
            if bearer := auth.get("bearer"):
                self._headers["Authorization"] = f"Bearer {bearer}"
            elif auth.get("username") and auth.get("password"):
                pair = f"{auth['username']}:{auth['password']}"
                self._headers["Authorization"] = (
                    f"Basic {base64.b64encode(pair.encode()).decode()}"
                )
        self._executor = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="molecule-log-http"
        )
        self._opener = build_opener(_NoRedirect())
        self._timeout = float(options.get("timeout", 5))
        self._batch = bool(options.get("batch"))
        self._batch_count = max(1, int(options.get("batchCount") or 10))
        self._batch_interval = max(1, int(options.get("batchInterval") or 5000)) / 1000
        self._batch_lock = Lock()
        self._pending: list[str] = []
        self._timer: Timer | None = None
        self._closed = False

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
        with self._batch_lock:
            if self._closed:
                return
            if not self._batch:
                self._executor.submit(self._send, line)
                return
            self._pending.append(line.rstrip("\n"))
            if len(self._pending) >= self._batch_count:
                self._submit_pending()
            elif self._timer is None:
                self._timer = Timer(self._batch_interval, self._flush)
                self._timer.daemon = True
                self._timer.start()

    def _submit_pending(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if self._pending:
            self._executor.submit(self._send, "[" + ",".join(self._pending) + "]")
            self._pending.clear()

    def _flush(self) -> None:
        with self._batch_lock:
            if not self._closed and current_thread() is self._timer:
                self._submit_pending()

    async def close(self) -> None:
        with self._batch_lock:
            self._closed = True
            self._submit_pending()
        await asyncio.to_thread(self._executor.shutdown, wait=True)


class _FileWriter:
    def __init__(self, options: Mapping[str, object]) -> None:
        filename, dirname = options.get("filename"), options.get("dirname")
        if not filename and not dirname:
            raise ValueError("The Winston file transport requires filename or dirname.")
        path = Path(filename or "winston.log")
        self._base = Path(dirname) / path.name if dirname else path
        self._base.parent.mkdir(parents=True, exist_ok=True)
        stream_options = options.get("options")
        flags = (
            stream_options.get("flags", "a")
            if isinstance(stream_options, Mapping)
            else "a"
        )
        self._mode = "x" if flags in {"ax", "wx"} else flags
        if self._mode not in {"a", "w", "x", "a+", "w+"}:
            raise ValueError(
                "The Winston file transport requires a supported write mode."
            )
        self._max_size = int(options.get("maxsize") or 0)
        self._max_files = int(options.get("maxFiles") or 0)
        self._tailable = bool(options.get("tailable"))
        self._archive = bool(options.get("zippedArchive"))
        self._rotation = options.get("rotationFormat")
        eol = options.get("eol")
        self._eol = eol if isinstance(eol, str) else os.linesep
        self._index = 0
        self._size = 0
        self._path = self._base
        self._stream: TextIO | None = None
        self._lock = Lock()
        if not options.get("lazy"):
            self._open()

    def _name(self, index: int, *, archived: bool = False) -> Path:
        suffix = str(index) if index else ""
        ending = self._base.suffix + (".gz" if archived and self._archive else "")
        return self._base.with_name(f"{self._base.stem}{suffix}{ending}")

    def _open(self) -> None:
        while (
            self._path.exists()
            and self._max_size
            and self._path.stat().st_size >= self._max_size
        ):
            self._rotate()
        self._stream = self._path.open(
            self._mode, encoding="utf-8", buffering=1, newline=""
        )
        self._size = self._path.stat().st_size

    def _rotate(self) -> None:
        self._close()
        if self._archive and self._path.exists():
            self._compress(self._path)
        if self._tailable:
            for index in range(max(2, self._max_files) - 1, 0, -1):
                previous = self._name(index - 1, archived=True)
                if previous.exists():
                    previous.replace(self._name(index, archived=True))
            return
        self._index += 1
        if self._max_files and self._index >= self._max_files:
            self._name(self._index - self._max_files, archived=True).unlink(
                missing_ok=True
            )
        suffix = str(self._rotation()) if callable(self._rotation) else str(self._index)
        next_file = self._base.with_name(
            f"{self._base.stem}{suffix}{self._base.suffix}"
        )
        if self._path == next_file:
            raise ValueError("The Winston rotation format must choose a new filename.")
        self._path = next_file

    @staticmethod
    def _compress(path: Path) -> None:
        with NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
            compressed = Path(temporary.name)
            try:
                with path.open("rb") as source, gzip.GzipFile(
                    fileobj=temporary, mode="wb"
                ) as output:
                    shutil.copyfileobj(source, output)
                temporary.close()
                compressed.replace(path.with_suffix(path.suffix + ".gz"))
                path.unlink()
            finally:
                compressed.unlink(missing_ok=True)

    def write(self, line: str) -> None:
        with self._lock:
            if self._max_size and self._size >= self._max_size:
                self._rotate()
            if self._stream is None:
                self._open()
            outgoing = line.removesuffix("\n") + self._eol
            self._stream.write(outgoing)
            self._size += len(outgoing.encode())

    def close(self) -> None:
        with self._lock:
            self._close()

    def _close(self) -> None:
        if self._stream is not None:
            self._stream.close()
            self._stream = None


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
        self._transports: list[
            tuple[LogLevel | None, TextIO | _HttpWriter | _FileWriter]
        ] = []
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
                    if (stream := spec.options.get("stream")) is not None:
                        if not callable(getattr(stream, "write", None)) or any(
                            spec.options.get(key)
                            for key in ("filename", "dirname", "maxsize")
                        ):
                            raise ValueError(
                                "The Winston file transport requires one compatible destination."
                            )
                        destination = stream
                    else:
                        destination = _FileWriter(spec.options)
                        files.callback(destination.close)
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
        first, *rest = args
        fields = {}
        if isinstance(first, str) and len(rest) == 1 and isinstance(rest[0], Mapping):
            message, fields = first, safe_value(rest[0])
        elif (
            isinstance(first, str)
            and len(rest) == 1
            and isinstance(rest[0], BaseException)
        ):
            message, fields = first, {"error": safe_value(rest[0])}
        else:
            message = format_log_message(args)
        record = {
            **fields,
            "timestamp": time.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "level": display,
            "message": message,
        }
        structured = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        suffix = (
            f" {json.dumps(fields, ensure_ascii=False, separators=(',', ':'))}"
            if fields
            else ""
        )
        console = f"{time.astimezone():%H:%M:%S} {color_log_text(display, _COLORS[level])}: {message}{suffix}"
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
