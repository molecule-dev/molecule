"""Bounded JSON messaging for pinned Node libraries embedded by the Python API."""

import asyncio
import json
import os
import re
import shutil
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from importlib.resources import as_file, files
from itertools import count
from pathlib import Path
from typing import Any

_FRAME_LIMIT = 24 * 1024 * 1024


def managed_node_packages(package: str, variable: str) -> Path | None:
    """Find an application-configured or scaffold-managed package directory."""
    if path := os.getenv(variable):
        return Path(path).expanduser().resolve()
    current = Path.cwd()
    for directory in (current, current / "api", *current.parents):
        manifest = directory / "molecule.python.json"
        if not manifest.is_file():
            continue
        try:
            runtime = json.loads(manifest.read_text(encoding="utf-8")).get(
                "nodeRuntime"
            )
        except (OSError, ValueError, AttributeError):
            return None
        if isinstance(runtime, str) and re.fullmatch(r"[a-f0-9]{16}", runtime):
            path = directory / ".molecule-python-node" / runtime
            if (path / "node_modules" / package / "package.json").is_file():
                return path
        return None
    return None


class NativeNodeError(RuntimeError):
    """The worker rejected an operation or exited before returning its result."""


class NativeNodeWorker:
    def __init__(
        self,
        program: str,
        packages: str | Path,
        setup: Mapping[str, object] | None = None,
        callbacks: Mapping[str, Callable[..., Awaitable[object]]] | None = None,
    ) -> None:
        self._program = program
        self._packages = Path(packages).expanduser().resolve()
        self._setup = setup or {}
        self._callbacks = dict(callbacks or {})
        self._process: asyncio.subprocess.Process | None = None
        self._reader: asyncio.Task[None] | None = None
        self._writers = asyncio.Lock()
        self._startup = asyncio.Lock()
        self._next = count(1)
        self._requests: dict[int, asyncio.Future[Any]] = {}
        self._callback_tasks: dict[int, asyncio.Task[None]] = {}

    async def _start(self) -> asyncio.subprocess.Process:
        async with self._startup:
            if (process := self._process) is not None and process.returncode is None:
                return process
            node = shutil.which("node")
            if node is None:
                raise NativeNodeError(
                    "The managed Python backend requires Node.js for this package"
                )
            resource = files("molecule_api").joinpath(self._program)
            with as_file(resource) as path:
                process = await asyncio.create_subprocess_exec(
                    node,
                    str(path),
                    str(self._packages),
                    env={"PATH": os.getenv("PATH", os.defpath)},
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL,
                    limit=_FRAME_LIMIT,
                )
                self._process = process
                self._reader = asyncio.create_task(self._receive(process))
                try:
                    await self._send(
                        process,
                        {
                            "type": "setup",
                            "config": self._setup,
                            "callbacks": list(self._callbacks),
                        },
                    )
                except BaseException:
                    await self._stop(process)
                    raise
            return process

    async def _send(
        self, process: asyncio.subprocess.Process, message: Mapping[str, object]
    ) -> None:
        payload = (
            json.dumps(message, separators=(",", ":"), allow_nan=False).encode() + b"\n"
        )
        if len(payload) > _FRAME_LIMIT:
            raise ValueError("The native worker input exceeds the frame size limit")
        async with self._writers:
            if process.stdin is None or process.stdin.is_closing():
                raise NativeNodeError("The native worker stream is closed")
            try:
                process.stdin.write(payload)
                await process.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                raise NativeNodeError(
                    "The native worker stream closed before accepting the request"
                ) from None

    async def _receive(self, process: asyncio.subprocess.Process) -> None:
        assert process.stdout is not None
        try:
            while line := await process.stdout.readline():
                message = json.loads(line)
                if message.get("type") == "callback":
                    if len(self._callback_tasks) >= 64:
                        raise NativeNodeError(
                            "The native worker exceeded its callback concurrency limit"
                        )
                    key = message["id"]
                    task = asyncio.create_task(self._answer_callback(process, message))
                    self._callback_tasks[key] = task
                    task.add_done_callback(
                        lambda _, key=key: self._callback_tasks.pop(key, None)
                    )
                    continue
                if message.get("type") == "callback-cancel":
                    if task := self._callback_tasks.get(message.get("id")):
                        task.cancel()
                    continue
                future = self._requests.get(message.get("id"))
                if future is not None and not future.done():
                    if message.get("ok") is True:
                        future.set_result(message.get("result"))
                    else:
                        code = message.get("code")
                        error = NativeNodeError(
                            f"Native package operation failed ({code})"
                            if isinstance(code, str)
                            and re.fullmatch(r"[A-Za-z0-9_.-]{1,45}", code)
                            else "Native package operation failed"
                        )
                        future.set_exception(error)
        except (AttributeError, KeyError, OSError, ValueError, NativeNodeError):
            # No worker-supplied text leaves this transport.
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.terminate()
        finally:
            if process is self._process:
                for future in self._requests.values():
                    if not future.done():
                        future.set_exception(
                            NativeNodeError("The managed Node worker stopped")
                        )

    async def _answer_callback(
        self, process: asyncio.subprocess.Process, message: dict[str, Any]
    ) -> None:
        status: dict[str, object] = {
            "type": "callback-result",
            "id": message.get("id"),
            "ok": False,
        }
        method = self._callbacks.get(message.get("name", ""))
        try:
            if method is not None:
                result = await method(*message["args"])
                status.update(ok=True, result=result)
        except Exception:  # noqa: BLE001 - host callback errors may contain per-request credentials
            status["ok"] = False
        try:
            await self._send(process, status)
        except (NativeNodeError, TypeError, ValueError):
            # A stopped worker cannot consume its callback result.
            if process.returncode is None and status["ok"] is True:
                with suppress(NativeNodeError):
                    await self._send(
                        process,
                        {"type": "callback-result", "id": status["id"], "ok": False},
                    )

    async def call(
        self, name: str, args: Sequence[object] = (), *, timeout: float = 180
    ) -> Any:
        process = await self._start()
        request_id = next(self._next)
        future = asyncio.get_running_loop().create_future()
        self._requests[request_id] = future
        try:
            async with asyncio.timeout(timeout):
                await self._send(
                    process,
                    {"type": "request", "id": request_id, "name": name, "args": args},
                )
                return await future
        except (TimeoutError, asyncio.CancelledError):
            with suppress(NativeNodeError, TimeoutError):
                async with asyncio.timeout(1):
                    await self._send(process, {"type": "cancel", "id": request_id})
            raise
        finally:
            self._requests.pop(request_id, None)
            if future.done() and not future.cancelled():
                future.exception()

    @staticmethod
    async def _stop(process: asyncio.subprocess.Process) -> None:
        if process.stdin:
            process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), 5)
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()

    async def close(self) -> None:
        async with self._startup:
            if self._process is None:
                return
            callbacks = tuple(self._callback_tasks.values())
            for task in callbacks:
                task.cancel()
            await asyncio.gather(*callbacks, return_exceptions=True)
            await self._stop(self._process)
            if self._reader is not None:
                await self._reader
            self._process = self._reader = None
