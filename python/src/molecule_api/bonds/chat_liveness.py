"""Watch provider streams across response headers and the first content event."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import Literal

import httpx

from molecule_api.ai import ChatEvent

_CONTENT = frozenset(
    {"text", "thinking", "tool_use", "tool_use_start", "tool_input_delta"}
)


class ChatStreamStalled(TimeoutError):
    def __init__(self, progress: "ChatLiveness") -> None:
        super().__init__("The model stream stalled.")
        self.progress = progress


class ChatLiveness:
    def __init__(
        self,
        first_ms: float,
        silence_ms: float,
        ceiling_ms: float,
        signal: asyncio.Event | None,
    ) -> None:
        self._clock = asyncio.get_running_loop().time
        self._silence = silence_ms / 1000
        self._started = self._clock()
        self._deadline = self._started + first_ms / 1000
        self._ceiling = self._started + ceiling_ms / 1000
        self._signal = signal
        self._timer: asyncio.Timeout | None = None
        self.phase: Literal["before_content", "after_content"] = "before_content"
        self.streamed_chars = 0
        self.keep_alives = 0

    @property
    def elapsed_ms(self) -> int:
        return round((self._clock() - self._started) * 1000)

    @asynccontextmanager
    async def watch(self) -> AsyncIterator[None]:
        # Keep the timeout scoped to I/O. The consumer can process an event
        # outside the generator without inheriting the cancellation timer.
        timer = asyncio.timeout_at(min(self._deadline, self._ceiling))
        self._timer = timer
        cancel = (
            asyncio.create_task(self._watch_signal(self._signal, timer))
            if self._signal is not None
            else None
        )
        try:
            async with timer:
                yield
        except TimeoutError as error:
            if timer.expired() and (
                self._deadline <= self._ceiling
                or (self._signal is not None and self._signal.is_set())
            ):
                raise ChatStreamStalled(self) from error
            raise
        finally:
            self._timer = None
            if cancel is not None:
                cancel.cancel()
                with suppress(asyncio.CancelledError):
                    await cancel

    async def _watch_signal(
        self, signal: asyncio.Event, timer: asyncio.Timeout
    ) -> None:
        await signal.wait()
        if self._timer is timer and not timer.expired():
            timer.reschedule(self._clock())

    def see_bytes(self) -> None:
        if self.phase == "after_content":
            self._started = self._clock()
            self._deadline = self._started + self._silence
            if self._timer is not None:
                self._timer.reschedule(min(self._deadline, self._ceiling))

    def see_event(self, event: ChatEvent) -> None:
        kind = event["type"]
        if self.phase == "before_content" and kind in _CONTENT:
            self.phase = "after_content"
            self.see_bytes()
        if kind in ("text", "thinking"):
            self.streamed_chars += (
                len(event["content"].encode("utf-16-le", errors="surrogatepass")) // 2
            )
        if kind == "keep_alive":
            self.keep_alives += 1

    def observe(self, response: httpx.Response) -> None:
        if isinstance(response.stream, httpx.AsyncByteStream):
            response.stream = _ObservedBytes(response.stream, self)


class _ObservedBytes(httpx.AsyncByteStream):
    def __init__(self, stream: httpx.AsyncByteStream, progress: ChatLiveness) -> None:
        self._stream = stream
        self._progress = progress

    async def __aiter__(self) -> AsyncIterator[bytes]:
        async for chunk in self._stream:
            if chunk:
                self._progress.see_bytes()
            yield chunk

    async def aclose(self) -> None:
        await self._stream.aclose()
