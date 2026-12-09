"""Attached command streams for a scoped Docker development sandbox."""

import asyncio
import codecs
import logging
from collections.abc import Awaitable, Callable

from molecule_api.bonds.docker_sandbox_engine import (
    DockerSandboxError,
    SandboxDockerEngine,
)
from molecule_api.code_sandbox import TerminalSize

_MAX_FRAME = 50 * 1024 * 1024
_MAX_PENDING = 128 * 1024
_LOG = logging.getLogger(__name__)


class DockerSpawn:
    def __init__(
        self,
        engine: SandboxDockerEngine,
        exec_id: str,
        streams: tuple[asyncio.StreamReader, asyncio.StreamWriter],
        *,
        tty: bool,
        terminate: Callable[[], Awaitable[None]],
        cleanup: Callable[[], Awaitable[None]],
    ) -> None:
        self._engine = engine
        self._exec_id = exec_id
        self._reader, self._writer = streams
        self._tty = tty
        self._terminate = terminate
        self._cleanup = cleanup
        self._listeners: dict[int, list[Callable[[str], None]]] = {1: [], 2: []}
        self._pending = {1: "", 2: ""}
        self._closed = False
        self._close_callbacks: list[Callable[[], None]] = []
        self._kill_task: asyncio.Task[None] | None = None
        self._resize_tasks: set[asyncio.Task[None]] = set()
        self._watch = asyncio.create_task(self._consume())

    def write(self, data: str) -> None:
        if not self._writer.is_closing():
            encoded = data.encode()
            if (
                self._writer.transport.get_write_buffer_size() + len(encoded)
                > _MAX_PENDING
            ):
                raise BufferError("Docker exec input exceeds the pending buffer limit")
            self._writer.write(encoded)

    def on_stdout(self, listener: Callable[[str], None]) -> None:
        self._attach(1, listener)

    def on_stderr(self, listener: Callable[[str], None]) -> None:
        if not self._tty:
            self._attach(2, listener)

    def _attach(self, stream: int, listener: Callable[[str], None]) -> None:
        self._listeners[stream].append(listener)
        if pending := self._pending[stream]:
            self._pending[stream] = ""
            listener(pending)

    def on_close(self, listener: Callable[[], None]) -> None:
        if self._closed:
            listener()
        else:
            self._close_callbacks.append(listener)

    def kill(self) -> None:
        if not self._closed and self._kill_task is None:
            self._kill_task = asyncio.create_task(self._kill())

    async def _running(self) -> bool:
        result = await self._engine.json(
            "GET", f"/exec/{self._exec_id}/json", "check attached exec"
        )
        return result.get("Running") is not False

    async def _kill(self) -> None:
        try:
            if await self._running():
                await self._terminate()
        except DockerSandboxError:
            _LOG.debug("Docker did not confirm termination of an attached exec")

    def _emit(self, stream: int, data: str) -> None:
        if not data:
            return
        if not self._listeners[stream]:
            self._pending[stream] = (self._pending[stream] + data)[-_MAX_PENDING:]
            return
        for listener in tuple(self._listeners[stream]):
            try:
                listener(data)
            except Exception as error:  # noqa: BLE001 - a subscriber cannot break the Docker stream
                _LOG.warning(
                    "Docker exec stream listener failed (%s)", type(error).__name__
                )

    async def _consume(self) -> None:
        decoders = {
            stream: codecs.getincrementaldecoder("utf-8")(errors="replace")
            for stream in (1, 2)
        }
        try:
            while True:
                if self._tty:
                    data = await asyncio.wait_for(self._reader.read(65536), 600)
                    if not data:
                        break
                    self._emit(1, decoders[1].decode(data))
                    continue
                header = await asyncio.wait_for(self._reader.readexactly(8), 600)
                stream, length = header[0], int.from_bytes(header[4:], "big")
                if stream not in decoders or any(header[1:4]) or length > _MAX_FRAME:
                    raise DockerSandboxError("read attached Docker stream frame", None)
                while length:
                    data = await asyncio.wait_for(
                        self._reader.readexactly(min(length, 65536)), 600
                    )
                    length -= len(data)
                    self._emit(stream, decoders[stream].decode(data))
        except (DockerSandboxError, OSError, TimeoutError, asyncio.IncompleteReadError):
            _LOG.debug("Docker exec output stream ended")
        finally:
            self._writer.close()
            for stream, decoder in decoders.items():
                self._emit(stream, decoder.decode(b"", final=True))
        try:
            async with asyncio.timeout(30):
                while await self._running():
                    await asyncio.sleep(0.025)
        except DockerSandboxError as error:
            if error.status != 404:
                return
        except TimeoutError:
            return
        self._closed = True
        try:
            await self._cleanup()
        except DockerSandboxError:
            _LOG.debug("Docker exec marker cleanup could not be confirmed")
        for listener in self._close_callbacks:
            try:
                listener()
            except Exception as error:  # noqa: BLE001 - notify every subscriber
                _LOG.warning(
                    "Docker exec completion listener failed (%s)", type(error).__name__
                )
        self._close_callbacks.clear()

    def _resize(self, size: TerminalSize) -> None:
        if not self._closed:
            request = asyncio.create_task(self._resize_remote(size))
            self._resize_tasks.add(request)
            request.add_done_callback(self._resize_tasks.discard)

    async def _resize_remote(self, size: TerminalSize) -> None:
        try:
            await self._engine.bytes(
                "POST",
                f"/exec/{self._exec_id}/resize",
                "resize attached terminal",
                params={"h": str(max(1, size["rows"])), "w": str(max(1, size["cols"]))},
            )
        except DockerSandboxError:
            _LOG.debug("Docker exec resized after terminal closed")


class DockerTerminal(DockerSpawn):
    def resize(self, size: TerminalSize) -> None:
        self._resize(size)
