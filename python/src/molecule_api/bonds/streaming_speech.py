"""Self-hosted Audio8 and Confucius4 realtime transcription providers."""

import asyncio
import json
import os
from base64 import b64encode
from collections.abc import AsyncGenerator, AsyncIterable, Mapping
from contextlib import aclosing
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from molecule_api.ai_speech import (
    TranscribeParams,
    TranscribeResult,
    TranscribeStreamParams,
    TranscriptionStreamEvent,
)
from molecule_api.bonds.molecule_service import _private_http
from molecule_api.bonds.speech_pcm import (
    TARGET_SAMPLE_RATE,
    one_audio_chunk,
    target_blocks,
    wav_to_target_pcm,
)
from molecule_api.js_values import js_number
from molecule_api.secrets import SecretDefinition

DEFAULT_AUDIO8_REALTIME_URL = "ws://127.0.0.1:18191/v1/realtime"
DEFAULT_TARGET_DELAY_MS = 480
DEFAULT_AUDIO8_MODEL = "audio8-asr-infinite"
CONFUCIUS4_EOS = "YOUDAO_ONETIME_ASR_STREAM_EOS"
_DEFAULT_FINAL_TIMEOUT_MS = 30_000


class SpeechSocketError(RuntimeError):
    def __init__(self, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.status = status


class Audio8SpeechError(SpeechSocketError):
    def __init__(self, message: str, status: int = 0, code: str | None = None) -> None:
        super().__init__(message, status)
        self.code = code


class Confucius4SpeechError(SpeechSocketError):
    pass


def to_audio8_language(language: str | None, fallback: str = "en") -> str:
    if not language:
        return fallback
    primary = language.lower().replace("_", "-").split("-", 1)[0]
    if primary not in {"zh", "en"}:
        raise ValueError("Audio8 supports Chinese (zh) and English (en) only")
    return primary


def assert_target_delay(delay_ms: float) -> int:
    if (
        type(delay_ms) not in (int, float)
        or not 240 <= delay_ms <= 560
        or not any(delay_ms % clock == 0 for clock in (80, 120, 160))
    ):
        raise ValueError(
            "Audio8 delay must be 240–560 ms and a multiple of 80, 120, or 160"
        )
    return int(delay_ms)


def _json_frame(frame: str | bytes) -> dict[str, Any] | None:
    try:
        value = json.loads(frame)
        return value if isinstance(value, dict) else None
    except (UnicodeError, ValueError, RecursionError):
        return None


async def speech_socket_frames(
    url: str,
    outgoing: AsyncGenerator[str | bytes],
    signal: asyncio.Event | None,
    final_timeout_ms: float,
    *,
    headers: Mapping[str, str] | None = None,
) -> AsyncGenerator[dict[str, Any]]:
    """Relay frames while input is open, then allow time for the last result."""
    from websockets.asyncio.client import ClientConnection, connect
    from websockets.exceptions import ConnectionClosed, WebSocketException

    if signal is not None and signal.is_set():
        return

    class DirectConnection(connect):
        # A self-hosted service can receive credentials in its first data frame.
        def process_redirect(self, exc: Exception) -> Exception:
            return exc

    async def send(socket: ClientConnection) -> None:
        async with aclosing(outgoing):
            async for frame in outgoing:
                await socket.send(frame)

    try:
        async with DirectConnection(
            url,
            additional_headers=headers,
            close_timeout=1,
            proxy=None,
        ) as socket:
            sender = asyncio.create_task(send(socket))
            reader = asyncio.create_task(socket.recv())
            abort = asyncio.create_task(signal.wait()) if signal is not None else None
            waiting: set[asyncio.Task[Any]] = {sender, reader}
            if abort is not None:
                waiting.add(abort)
            deadline = None
            clock = asyncio.get_running_loop().time
            try:
                while True:
                    timeout = None if deadline is None else deadline - clock()
                    if timeout is not None and timeout <= 0:
                        raise SpeechSocketError(
                            "Speech server timed out after end of audio"
                        )
                    done, _ = await asyncio.wait(
                        waiting, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
                    )
                    if not done:
                        raise SpeechSocketError(
                            "Speech server timed out after end of audio"
                        )
                    if abort is not None and abort in done:
                        return
                    if reader in done:
                        frame = _json_frame(reader.result())
                        waiting.remove(reader)
                        reader = asyncio.create_task(socket.recv())
                        waiting.add(reader)
                        if frame is not None:
                            yield frame
                    if sender in done:
                        sender.result()
                        waiting.remove(sender)
                        deadline = clock() + final_timeout_ms / 1000
            finally:
                for task in waiting:
                    task.cancel()
                await asyncio.gather(*waiting, return_exceptions=True)
    except ConnectionClosed as error:
        status = int(error.rcvd.code) if error.rcvd else 1006
        raise SpeechSocketError(
            f"Speech server closed the connection ({status})", status
        ) from None
    except (WebSocketException, OSError, TimeoutError, ValueError):
        raise SpeechSocketError("Speech server connection failed") from None


class Audio8Speech:
    name = "audio8"
    streaming_append_only = False
    secret_definitions = (
        SecretDefinition(
            "AUDIO8_REALTIME_URL", "Audio8 realtime WebSocket URL.", required=False
        ),
        SecretDefinition(
            "AUDIO8_TARGET_DELAY_MS",
            "Audio8 transcription delay in milliseconds.",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        realtime_url: str | None = None,
        target_delay_ms: int | None = None,
        model: str = DEFAULT_AUDIO8_MODEL,
        default_language: str = "en",
        chunk_ms: float = 100,
        final_timeout_ms: float = _DEFAULT_FINAL_TIMEOUT_MS,
    ) -> None:
        self._url = realtime_url
        self._target_delay = target_delay_ms
        self._model = model
        self._language = default_language
        self._chunk_ms = chunk_ms
        self._final_timeout_ms = final_timeout_ms

    async def _frames(
        self, audio: AsyncIterable[bytes], params: TranscribeStreamParams
    ) -> AsyncGenerator[dict[str, Any]]:
        language = to_audio8_language(params.get("language"), self._language)
        delay: float | None = self._target_delay
        if delay is None:
            raw = os.getenv("AUDIO8_TARGET_DELAY_MS")
            delay = js_number(raw) if raw else DEFAULT_TARGET_DELAY_MS
        delay = assert_target_delay(delay)
        block_bytes = max(2, int(TARGET_SAMPLE_RATE * self._chunk_ms / 1000) * 2)

        async def outgoing() -> AsyncGenerator[str | bytes]:
            yield json.dumps(
                {
                    "type": "session.update",
                    "model": params.get("model", self._model),
                    "language": language,
                    "target_delay_ms": delay,
                }
            )
            yield json.dumps({"type": "input_audio_buffer.commit", "final": False})
            async for block in target_blocks(
                audio, params.get("sampleRate", TARGET_SAMPLE_RATE), block_bytes
            ):
                yield json.dumps(
                    {
                        "type": "input_audio_buffer.append",
                        "audio": b64encode(block).decode("ascii"),
                    }
                )
            yield json.dumps({"type": "input_audio_buffer.commit", "final": True})

        url = (
            self._url or os.getenv("AUDIO8_REALTIME_URL") or DEFAULT_AUDIO8_REALTIME_URL
        )
        async with aclosing(
            speech_socket_frames(
                url, outgoing(), params.get("signal"), self._final_timeout_ms
            )
        ) as frames:
            async for frame in frames:
                yield frame

    async def _transcribe(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        async with aclosing(self._frames(audio, params)) as frames:
            async for frame in frames:
                if frame.get("type") == "transcription.done":
                    text = frame.get("text")
                    yield {
                        "type": "final",
                        "text": text if isinstance(text, str) else "",
                    }
                    return
                if frame.get("type") == "error":
                    raise SpeechSocketError("Audio8 realtime server returned an error")
                delta = frame.get("delta")
                if (
                    frame.get("type") == "transcription.delta"
                    and isinstance(delta, str)
                    and delta
                ):
                    yield {"type": "partial", "text": delta}

    async def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams | None = None,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        try:
            async with aclosing(self._transcribe(audio, params or {})) as events:
                async for event in events:
                    yield event
        except SpeechSocketError as error:
            yield {"type": "error", "message": str(error)}

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        language = to_audio8_language(params.get("language"), self._language)
        stream: TranscribeStreamParams = {"language": language}
        if "model" in params:
            stream["model"] = params["model"]
        pcm = wav_to_target_pcm(params["audio"])
        try:
            async with aclosing(
                self._transcribe(one_audio_chunk(pcm), stream)
            ) as events:
                async for event in events:
                    if event["type"] == "final":
                        return {"text": event["text"], "language": language}
        except SpeechSocketError as error:
            raise Audio8SpeechError(str(error), error.status) from None
        return {"text": "", "language": language}


class Confucius4Speech:
    name = "confucius4"
    streaming_append_only = True
    secret_definitions = (
        SecretDefinition(
            "CONFUCIUS4_WS_URL", "Confucius4 WebSocket URL.", required=False
        ),
        SecretDefinition("CONFUCIUS4_SECRET_KEY", "Confucius4 server secret key."),
        SecretDefinition(
            "CONFUCIUS4_SYSTEM_PROMPT",
            "Confucius4 default system prompt.",
            required=False,
        ),
    )

    def __init__(
        self,
        secret_key: str | None = None,
        *,
        ws_url: str | None = None,
        system_prompt: str | None = None,
        default_language: str = "zhen",
        use_vad: bool = False,
        mode: str = "slow",
        smooth: bool | None = None,
        final_timeout_ms: float = _DEFAULT_FINAL_TIMEOUT_MS,
    ) -> None:
        self._secret_key = secret_key
        self._url = ws_url
        self._prompt = system_prompt
        self._language = default_language
        self._use_vad = use_vad
        self._mode = mode
        self._smooth = smooth
        self._final_timeout_ms = final_timeout_ms

    async def _transcribe(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        prompt = params.get("prompt", self._prompt)
        if prompt is None:
            prompt = os.getenv("CONFUCIUS4_SYSTEM_PROMPT")
        if prompt and len(prompt.encode("utf-16-le", "surrogatepass")) // 2 > 4000:
            raise ValueError(
                "Confucius4 accepts a system prompt of at most 4000 UTF-16 units"
            )
        secret_key = self._secret_key or os.getenv("CONFUCIUS4_SECRET_KEY")
        if not secret_key:
            raise ValueError(
                "Set CONFUCIUS4_SECRET_KEY to connect to the Confucius4 server"
            )
        url = (
            self._url
            or os.getenv("CONFUCIUS4_WS_URL")
            or "ws://127.0.0.1:8272/asr_stream_api_v1"
        )
        endpoint = urlsplit(url)
        if not endpoint.hostname or not (
            endpoint.scheme == "wss"
            or (endpoint.scheme == "ws" and _private_http(endpoint.hostname))
        ):
            raise ValueError("Confucius4 requires WSS or a private WS endpoint")
        header = {
            "channels": 1,
            "sample_rate": TARGET_SAMPLE_RATE,
            "requestId": str(uuid4()),
            "language": params.get("language", self._language),
            "use_vad": self._use_vad,
            "secret_key": secret_key,
            "mode": self._mode,
        }
        if self._smooth is not None:
            header["smooth"] = self._smooth
        if prompt:
            header["system_prompt"] = prompt

        async def outgoing() -> AsyncGenerator[str | bytes]:
            yield json.dumps(header)
            async for block in target_blocks(
                audio, params.get("sampleRate", TARGET_SAMPLE_RATE), 5120
            ):
                yield block
            yield CONFUCIUS4_EOS

        segment = ""
        try:
            async with aclosing(
                speech_socket_frames(
                    url, outgoing(), params.get("signal"), self._final_timeout_ms
                )
            ) as frames:
                async for frame in frames:
                    if frame.get("status") == "error":
                        raise SpeechSocketError("Confucius4 server returned an error")
                    message = frame.get("msg")
                    if not isinstance(message, dict):
                        continue
                    text = message.get("text")
                    if isinstance(text, str) and text:
                        segment += text
                        yield {"type": "delta", "text": text}
                    if message.get("reset") is True:
                        if segment:
                            yield {"type": "final", "text": segment}
                            segment = ""
                        yield {"type": "turn-end"}
        except SpeechSocketError as error:
            if error.status == 4401:
                raise SpeechSocketError(
                    "Confucius4 server rejected its secret key", 4401
                ) from None
            if error.status != 1000:
                raise
            if segment:
                yield {"type": "final", "text": segment}

    async def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams | None = None,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        try:
            async with aclosing(self._transcribe(audio, params or {})) as events:
                async for event in events:
                    yield event
        except SpeechSocketError as error:
            yield {"type": "error", "message": str(error)}

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        stream: TranscribeStreamParams = {}
        if "language" in params:
            stream["language"] = params["language"]
        if "prompt" in params:
            stream["prompt"] = params["prompt"]
        pcm = wav_to_target_pcm(params["audio"])
        settled: list[str] = []
        try:
            async with aclosing(
                self._transcribe(one_audio_chunk(pcm), stream)
            ) as events:
                async for event in events:
                    if event["type"] == "final":
                        settled.append(event["text"])
        except SpeechSocketError as error:
            raise Confucius4SpeechError(str(error), error.status) from None
        return {"text": "".join(settled)}
