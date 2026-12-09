"""Translate E2B command and terminal streams to the Molecule process contract."""

import asyncio
import codecs
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from molecule_api.code_sandbox import SpawnOptions, TerminalSize

_LIMIT = 128 * 1024
_LOGGER = logging.getLogger(__name__)
_START_TERMINAL = (
    'mol_pty_command="$MOL_CODE_SANDBOX_PTY_COMMAND"; '
    'unset MOL_CODE_SANDBOX_PTY_COMMAND; exec /bin/sh -c "$mol_pty_command"\n'
)


class E2BProcess:
    def __init__(self, gate: asyncio.Lock) -> None:
        self._gate = gate
        self._closed = False
        self._pending: dict[str, str] = {"stdout": "", "stderr": ""}
        self._listeners: dict[str, list[Callable[[str], None]]] = {
            "stdout": [],
            "stderr": [],
        }
        self._close_listeners: list[Callable[[], None]] = []
        self._tasks: set[asyncio.Task[None]] = set()
        self._terminal: Any = None
        self._handle: Any = None
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._input_size = 0

    def _emit(self, stream: str, data: str) -> None:
        if not data:
            return
        if not self._listeners[stream]:
            self._pending[stream] = (self._pending[stream] + data)[-_LIMIT:]
        for listener in self._listeners[stream]:
            self._notify(listener, data)

    @staticmethod
    def _notify(listener: Callable[..., None], *args: str) -> None:
        try:
            listener(*args)
        except Exception as error:  # noqa: BLE001 - user callbacks cannot stop a stream
            _LOGGER.warning("E2B process observer failed (%s)", type(error).__name__)

    def _subscribe(self, stream: str, listener: Callable[[str], None]) -> None:
        self._listeners[stream].append(listener)
        if data := self._pending[stream]:
            self._pending[stream] = ""
            self._notify(listener, data)

    def on_stdout(self, listener: Callable[[str], None]) -> None:
        self._subscribe("stdout", listener)

    def on_stderr(self, listener: Callable[[str], None]) -> None:
        self._subscribe("stderr", listener)

    def on_close(self, listener: Callable[[], None]) -> None:
        if self._closed:
            self._notify(listener)
        else:
            self._close_listeners.append(listener)

    def _schedule(
        self, call: Callable[[], Awaitable[object]], *, sent: int = 0
    ) -> None:
        if self._closed:
            return

        async def run() -> None:
            try:
                async with self._gate:
                    if not self._closed:
                        await call()
            except Exception as error:  # noqa: BLE001 - operations can race the remote close
                _LOGGER.debug("E2B process action failed (%s)", type(error).__name__)
            finally:
                self._input_size -= sent

        task = asyncio.create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _wait(self) -> None:
        try:
            await self._handle.wait()
        except Exception as error:  # noqa: BLE001 - failure, timeout and termination all close a stream
            _LOGGER.debug("E2B process exited (%s)", type(error).__name__)
        finally:
            self._closed = True
            if self._terminal is not None:
                self._emit("stdout", self._decoder.decode(b"", final=True))
            for listener in self._close_listeners:
                self._notify(listener)
            self._close_listeners.clear()

    def write(self, data: str) -> None:
        if self._closed:
            return
        encoded = data.encode()
        if self._input_size + len(encoded) > _LIMIT:
            raise BufferError("E2B process input exceeds the pending byte limit")
        self._input_size += len(encoded)
        self._schedule(lambda: self._send(encoded), sent=len(encoded))

    async def _send(self, data: bytes) -> None:
        if self._terminal is None:
            await self._handle.send_stdin(data)
        else:
            await self._terminal.send_stdin(self._handle.pid, data)

    def kill(self) -> None:
        self._schedule(self._handle.kill)

    async def launch(
        self, native: Any, command: str, options: SpawnOptions, timeout: float
    ) -> None:
        envs = dict(options.get("env", {}))
        if size := options.get("pty"):
            from e2b.sandbox.commands.command_handle import PtySize

            self._terminal = getattr(native, "pty", None)
            if self._terminal is None:
                raise RuntimeError("The E2B SDK does not provide a terminal")
            self._handle = await self._terminal.create(
                PtySize(**size),
                on_data=lambda data: self._emit("stdout", self._decoder.decode(data)),
                cwd=options.get("cwd"),
                envs={**envs, "MOL_CODE_SANDBOX_PTY_COMMAND": command},
                timeout=timeout,
            )
            try:
                await self._send(_START_TERMINAL.encode())
            except Exception:
                await self._handle.kill()
                raise
        else:
            self._handle = await native.commands.run(
                command,
                cwd=options.get("cwd"),
                envs=envs,
                timeout=timeout,
                stdin=True,
                background=True,
                retain_output=False,
                on_stdout=lambda data: self._emit("stdout", data),
                on_stderr=lambda data: self._emit("stderr", data),
            )
        self._watch = asyncio.create_task(self._wait())


class E2BTerminal(E2BProcess):
    def resize(self, size: TerminalSize) -> None:
        from e2b.sandbox.commands.command_handle import PtySize

        if any(
            type(size.get(key)) is not int or not 1 <= size[key] <= 1000
            for key in ("rows", "cols")
        ):
            raise ValueError(
                "E2B terminal dimensions must be integers between 1 and 1000"
            )
        self._schedule(lambda: self._terminal.resize(self._handle.pid, PtySize(**size)))
