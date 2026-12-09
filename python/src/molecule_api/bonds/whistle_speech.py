"""Whistle transcription using Cactus's in-process Python CPU runtime."""

import asyncio
import os
import tempfile
from array import array
from collections import deque
from collections.abc import AsyncGenerator, AsyncIterable, Callable, Iterator, Sequence
from concurrent.futures import Future
from contextlib import suppress
from pathlib import Path
from threading import Lock
from typing import Any, Protocol, cast

import httpx

from molecule_api.ai_speech import (
    TranscribeParams,
    TranscribeResult,
    TranscribeStreamParams,
    TranscriptionSegment,
    TranscriptionStreamEvent,
    TranscriptionWord,
)
from molecule_api.bonds.speech_pcm import TARGET_SAMPLE_RATE
from molecule_api.bonds.whistle_audio import WhistleStreamAudio, decode_whistle_wav
from molecule_api.secrets import SecretDefinition

_LANGUAGES = ("en", "de", "fr", "es", "it", "nl", "pl")
_WINDOW = 30 * TARGET_SAMPLE_RATE
_MAX_WEIGHT_BYTES = 256 * 1024 * 1024


class WhistleEngineError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class _WhistleModel(Protocol):
    def transcribe(
        self,
        audio: array[float],
        language: str | None,
        keywords: str | None,
        word_timestamps: bool,
    ) -> dict[str, Any]: ...

    def stream(
        self,
        chunks: Iterator[array[float]],
        language: str | None,
        keywords: str | None,
    ) -> Iterator[dict[str, Any]]: ...


class _StreamGate:
    """Queue stream sessions across applications and their event loops."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._held = False
        self._waiters: deque[Future[None]] = deque()

    async def acquire(self) -> None:
        with self._lock:
            if not self._held:
                self._held = True
                return
            waiter: Future[None] = Future()
            self._waiters.append(waiter)
        try:
            await asyncio.wrap_future(waiter)
        except asyncio.CancelledError:
            if not waiter.cancel():
                self.release()
            raise

    def release(self) -> None:
        with self._lock:
            while self._waiters:
                waiter = self._waiters.popleft()
                if waiter.set_running_or_notify_cancel():
                    waiter.set_result(None)
                    return
            self._held = False


_STREAM_GATE = _StreamGate()


async def _engine_call[T](func: Callable[[], T]) -> T:
    """Wait for an in-flight native call before closing its stream on cancellation."""
    task = asyncio.create_task(asyncio.to_thread(func))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        with suppress(Exception):
            await task
        raise


def _language(value: str | None) -> str | None:
    if not value:
        return None
    primary = value.split("-", 1)[0].lower()
    if primary not in _LANGUAGES:
        raise ValueError(f"Whistle transcribes {', '.join(_LANGUAGES)}")
    return primary


def _keywords(value: str | Sequence[str] | None) -> str | None:
    return (value if isinstance(value, str) else "\n".join(value or ())) or None


class _Stream:
    """Supply one already-buffered chunk per pull of the synchronous engine."""

    def __init__(
        self, model: _WhistleModel, language: str | None, keywords: str | None
    ) -> None:
        self._pending: deque[array[float]] = deque()
        self._results = model.stream(self._chunks(), language, keywords)

    def _chunks(self) -> Iterator[array[float]]:
        while self._pending:
            yield self._pending.popleft()

    def push(self, pcm: array[float]) -> dict[str, Any]:
        self._pending.append(pcm)
        return next(self._results, {})

    def finish(self) -> dict[str, Any]:
        return next(self._results, {})

    def close(self) -> None:
        close = getattr(self._results, "close", None)
        if callable(close):
            close()


class WhistleSpeech:
    name = "whistle"
    streaming_append_only = True
    secret_definitions = (
        SecretDefinition(
            "NEEDLE_WHISTLE_WEIGHTS",
            "Local Whistle Cactus weights file.",
            required=False,
        ),
        SecretDefinition(
            "WHISTLE_WEIGHTS_URL",
            "Optional Whistle Cactus weights URL.",
            required=False,
        ),
        SecretDefinition(
            "CACTUS_LIB_PATH",
            "Optional local Cactus native runtime library.",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        weights_path: str | Path | None = None,
        weights_url: str | None = None,
        default_language: str | None = None,
        default_keywords: str | Sequence[str] | None = None,
        download_timeout_ms: float = 120_000,
    ) -> None:
        self._weights_path, self._weights_url = weights_path, weights_url
        self._default_language, self._default_keywords = (
            default_language,
            default_keywords,
        )
        self._timeout = download_timeout_ms / 1000
        self._model: _WhistleModel | None = None
        self._model_lock = Lock()
        self._storage: tempfile.TemporaryDirectory[str] | None = None

    def _download(self, url: str, path: Path) -> None:
        received = 0
        with (
            httpx.stream(
                "GET", url, timeout=self._timeout, follow_redirects=True
            ) as response,
            path.open("wb") as output,
        ):
            response.raise_for_status()
            for chunk in response.iter_bytes():
                received += len(chunk)
                if received > _MAX_WEIGHT_BYTES:
                    raise ValueError("Whistle weights exceed the supported size")
                output.write(chunk)

    def _load(self) -> _WhistleModel:
        with self._model_lock:
            if self._model is not None:
                return self._model
            storage = None
            try:
                from cactus.agent.whistle import Whistle

                path = self._weights_path or os.getenv("NEEDLE_WHISTLE_WEIGHTS")
                url = self._weights_url or os.getenv("WHISTLE_WEIGHTS_URL")
                if path is None and url:
                    storage = tempfile.TemporaryDirectory(prefix="molecule-whistle-")
                    path = Path(storage.name) / "whistle.cact"
                    self._download(url, path)
                if path is not None:
                    path = Path(path).resolve()
                self._model = cast(
                    _WhistleModel, Whistle(weights=path, buffer_size=1 << 20)
                )
            except ImportError:
                raise WhistleEngineError(
                    "load-failed", "Install molecule-api[speech-whistle] for Whistle"
                ) from None
            except (httpx.HTTPError, OSError, RuntimeError, ValueError):
                if storage is not None:
                    storage.cleanup()
                raise WhistleEngineError(
                    "load-failed", "Whistle could not load its engine or weights"
                ) from None
            self._storage = storage
            return self._model

    def _transcribe_audio(
        self,
        samples: array[float],
        language: str | None,
        keywords: str | None,
        want_words: bool,
    ) -> TranscribeResult:
        engine = self._load()
        result: TranscribeResult = {
            "text": "",
            "duration": len(samples) / TARGET_SAMPLE_RATE,
        }
        segments: list[TranscriptionSegment] = []
        words: list[TranscriptionWord] = []
        for start in range(0, len(samples), _WINDOW):
            window = samples[start : start + _WINDOW]
            transcript = engine.transcribe(window, language, keywords, want_words)
            if "language" not in result and transcript.get("language"):
                result["language"] = transcript["language"]
            text = transcript.get("text", "").strip()
            if not text:
                continue
            offset = start / TARGET_SAMPLE_RATE
            segments.append(
                {
                    "id": len(segments),
                    "start": offset,
                    "end": offset + len(window) / TARGET_SAMPLE_RATE,
                    "text": text,
                }
            )
            for word in transcript.get("words", []):
                words.append(
                    {
                        "word": word["word"],
                        "start": word["start"] + offset,
                        "end": word["end"] + offset,
                    }
                )
        result["text"] = " ".join(segment["text"] for segment in segments)
        if segments:
            result["segments"] = segments
        if words:
            result["words"] = words
        return result

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        language = _language(params.get("language", self._default_language))
        keywords = _keywords(params.get("prompt", self._default_keywords))
        want_words = params.get("timestampGranularity") in {"word", "both"}
        samples = await asyncio.to_thread(decode_whistle_wav, params["audio"])
        try:
            return await asyncio.to_thread(
                self._transcribe_audio, samples, language, keywords, want_words
            )
        except WhistleEngineError:
            raise
        except (OSError, RuntimeError, ValueError):
            raise WhistleEngineError(
                "transcribe-failed", "Whistle transcription failed"
            ) from None

    async def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams | None = None,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        options = params or {}
        converter = WhistleStreamAudio(options.get("sampleRate", TARGET_SAMPLE_RATE))
        language = _language(options.get("language", self._default_language))
        keywords = _keywords(options.get("prompt", self._default_keywords))
        signal = options.get("signal")
        session = None
        owns_gate = False
        committed = []
        previous = ""

        async def process(block: array[float]) -> dict[str, Any]:
            nonlocal session, owns_gate
            if session is None:
                await _STREAM_GATE.acquire()
                owns_gate = True
                if signal is not None and signal.is_set():
                    return {}
                model = await _engine_call(self._load)
                session = _Stream(model, language, keywords)
            active = session
            return await _engine_call(lambda: active.push(block))

        def settle(result: dict[str, Any]) -> str:
            text = result.get("text", "").strip()
            if text:
                committed.append(text)
            return text

        try:
            if signal is not None and signal.is_set():
                return
            async for chunk in audio:
                for block in converter.push(chunk):
                    if signal is not None and signal.is_set():
                        return
                    result = await process(block)
                    if text := settle(result):
                        yield {"type": "delta", "text": text}
                    pending = result.get("pending", "").strip()
                    if pending and pending != previous:
                        yield {"type": "partial", "text": pending}
                    previous = pending
            if signal is not None and signal.is_set():
                return
            if (tail := converter.finish()) and (text := settle(await process(tail))):
                yield {"type": "delta", "text": text}
            if signal is not None and signal.is_set():
                return
            if session is not None and (
                text := settle(await _engine_call(session.finish))
            ):
                yield {"type": "delta", "text": text}
            if committed:
                yield {"type": "final", "text": " ".join(committed)}
        except WhistleEngineError:
            raise
        except (OSError, RuntimeError, ValueError):
            raise WhistleEngineError(
                "stream-failed", "Whistle streaming transcription failed"
            ) from None
        finally:
            try:
                if session is not None:
                    with suppress(OSError, RuntimeError, ValueError):
                        await _engine_call(session.close)
            finally:
                if owns_gate:
                    _STREAM_GATE.release()
