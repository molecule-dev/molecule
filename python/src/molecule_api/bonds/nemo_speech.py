"""Batch and realtime transcription for a NeMo-Speech.cpp server."""

import asyncio
import json
import os
import re
from collections.abc import AsyncGenerator, AsyncIterable, Mapping
from contextlib import aclosing
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

from molecule_api.ai_speech import (
    DiarizationSegment,
    DiarizeParams,
    DiarizeResult,
    FinalTranscription,
    TranscribeParams,
    TranscribeResult,
    TranscribeStreamParams,
    TranscriptionSegment,
    TranscriptionStreamEvent,
    TranscriptionWord,
)
from molecule_api.bonds.molecule_service import _private_http
from molecule_api.bonds.speech_pcm import TARGET_SAMPLE_RATE, target_blocks, target_wav
from molecule_api.bonds.streaming_speech import SpeechSocketError, speech_socket_frames
from molecule_api.secrets import SecretDefinition

_DEFAULT_URL = "http://127.0.0.1:8080"
_TRANSCRIBE = "/v1/audio/transcriptions"
_DIARIZE = "/v1/audio/diarizations"
_REALTIME_EVENT = "conversation.item.input_audio_transcription"
_SPEAKER = re.compile(r"(?:speaker[_\s-]?)?(\d+)", re.IGNORECASE | re.ASCII)
_ERROR_CODES = {"invalid_request_error", "server_error"}


class NemoSpeechError(RuntimeError):
    def __init__(self, message: str, status: int = 0, code: str | None = None) -> None:
        super().__init__(message)
        self.status, self.code = status, code


def speaker_label(value: object) -> str | None:
    if type(value) is int and value >= 0:
        return f"speaker_{value}"
    if type(value) is float and value >= 0 and value.is_integer():
        return f"speaker_{int(value)}"
    if isinstance(value, str) and (text := value.strip()):
        match = _SPEAKER.fullmatch(text)
        return f"speaker_{match[1].lstrip('0') or '0'}" if match else text
    return None


def _timestamp(value: object) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    return 0


def _words(values: object) -> list[TranscriptionWord]:
    words: list[TranscriptionWord] = []
    if not isinstance(values, list):
        return words
    for raw in values:
        if not isinstance(raw, dict):
            continue
        text = raw.get("word")
        word: TranscriptionWord = {
            "word": text if isinstance(text, str) else "",
            "start": _timestamp(raw.get("start")),
            "end": _timestamp(raw.get("end")),
        }
        if (speaker := speaker_label(raw.get("speaker"))) is not None:
            word["speaker"] = speaker
        words.append(word)
    return words


def segments_from_words(
    words: list[TranscriptionWord],
) -> list[TranscriptionSegment] | None:
    if not any("speaker" in word for word in words):
        return None
    segments: list[TranscriptionSegment] = []
    for word in words:
        speaker, text = word.get("speaker"), word["word"].strip()
        if segments and segments[-1].get("speaker") == speaker:
            segments[-1]["end"] = word["end"]
            segments[-1]["text"] += f" {text}"
        else:
            segment: TranscriptionSegment = {
                "id": len(segments),
                "start": word["start"],
                "end": word["end"],
                "text": text,
            }
            if speaker is not None:
                segment["speaker"] = speaker
            segments.append(segment)
    return segments


def _validate_speakers(count: int | None) -> None:
    if count is not None and (type(count) is not int or not 1 <= count <= 8):
        raise ValueError("NeMo-Speech maxSpeakers must be an integer from 1 to 8")


class NemoSpeech:
    name = "nemo-speech"
    streaming_append_only = False
    secret_definitions = (
        SecretDefinition(
            "NEMO_SPEECH_URL", "NeMo-Speech.cpp server URL.", required=False
        ),
        SecretDefinition(
            "NEMO_SPEECH_API_KEY",
            "Optional NeMo-Speech.cpp server API key.",
            required=False,
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        default_model: str | None = None,
        timeout_ms: float = 300_000,
        final_timeout_ms: float = 30_000,
        session_update: Mapping[str, object] | None = None,
    ) -> None:
        self._key, self._url = api_key, base_url
        self._model = default_model
        self._timeout_ms, self._final_timeout_ms = timeout_ms, final_timeout_ms
        self._session_update = (
            dict(session_update) if session_update is not None else None
        )

    def _config(self) -> tuple[str, dict[str, str]]:
        url = (
            (self._url or os.getenv("NEMO_SPEECH_URL") or _DEFAULT_URL)
            .strip()
            .rstrip("/")
            .removesuffix("/v1")
        )
        key = self._key if self._key is not None else os.getenv("NEMO_SPEECH_API_KEY")
        parsed = urlsplit(url)
        if (
            not parsed.hostname
            or parsed.scheme not in {"http", "https"}
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("NEMO_SPEECH_URL must be an absolute HTTP or HTTPS URL")
        if key and parsed.scheme == "http" and not _private_http(parsed.hostname):
            raise ValueError(
                "An authenticated NeMo-Speech server requires HTTPS or a private HTTP endpoint"
            )
        return url, {"Authorization": f"Bearer {key}"} if key else {}

    async def _post(
        self, path: str, audio: bytes, fields: dict[str, str]
    ) -> httpx.Response:
        url, headers = self._config()
        wav = target_wav(audio)
        try:
            async with httpx.AsyncClient(
                timeout=self._timeout_ms / 1000, trust_env=False
            ) as client:
                response = await client.post(
                    url + path,
                    headers=headers,
                    data=fields,
                    files={"file": ("audio.wav", wav, "audio/wav")},
                )
        except (httpx.HTTPError, ValueError):
            raise NemoSpeechError("NeMo-Speech server request failed") from None
        if response.is_success:
            return response
        code = None
        try:
            body = response.json()
            error = body.get("error") if isinstance(body, dict) else None
            kind = error.get("type") if isinstance(error, dict) else None
            if isinstance(kind, str) and kind in _ERROR_CODES:
                code = kind
        except ValueError:
            pass
        raise NemoSpeechError(
            f"NeMo-Speech returned HTTP {response.status_code}",
            response.status_code,
            code,
        )

    @staticmethod
    def _json(response: httpx.Response) -> dict[str, Any]:
        try:
            body = response.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise NemoSpeechError(
                "NeMo-Speech returned invalid JSON", response.status_code
            )
        return body

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        format_ = params.get("responseFormat", "verbose_json")
        if params.get("diarize") and format_ != "verbose_json":
            raise ValueError(
                "NeMo-Speech diarization requires responseFormat verbose_json"
            )
        _validate_speakers(params.get("maxSpeakers"))
        fields: dict[str, str] = {"response_format": format_}
        if (model := params.get("model", self._model)) is not None:
            fields["model"] = model
        if "language" in params:
            fields["language"] = params["language"]
        if params.get("diarize"):
            fields["diarization"] = "true"
        response = await self._post(_TRANSCRIBE, params["audio"], fields)
        if format_ in {"text", "srt", "vtt"}:
            return {"text": response.text}
        body = self._json(response)
        text = body.get("text")
        result: TranscribeResult = {"text": text if isinstance(text, str) else ""}
        if isinstance(body.get("words"), list):
            result["words"] = _words(body["words"])
            if (segments := segments_from_words(result["words"])) is not None:
                result["segments"] = segments
        return result

    async def diarize(self, params: DiarizeParams) -> DiarizeResult:
        _validate_speakers(params.get("maxSpeakers"))
        response = await self._post(_DIARIZE, params["audio"], {})
        raw = self._json(response).get("segments")
        segments: list[DiarizationSegment] = []
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, dict):
                    segments.append(
                        {
                            "start": _timestamp(item.get("start")),
                            "end": _timestamp(item.get("end")),
                            "speaker": speaker_label(item.get("speaker"))
                            or "speaker_unknown",
                        }
                    )
        return {"segments": sorted(segments, key=lambda segment: segment["start"])}

    async def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams | None = None,
    ) -> AsyncGenerator[TranscriptionStreamEvent]:
        options = params or {}
        url, headers = self._config()
        endpoint = urlsplit(url)
        ws_url = urlunsplit(
            endpoint._replace(
                scheme="wss" if endpoint.scheme == "https" else "ws",
                path=endpoint.path + _TRANSCRIBE + "/realtime",
            )
        )
        ready = asyncio.Event()
        committed = False

        async def outgoing() -> AsyncGenerator[str | bytes]:
            nonlocal committed
            try:
                await asyncio.wait_for(ready.wait(), self._final_timeout_ms / 1000)
            except TimeoutError:
                raise SpeechSocketError(
                    "NeMo-Speech did not create a realtime session"
                ) from None
            if self._session_update is not None:
                yield json.dumps({**self._session_update, "type": "session.update"})
            async for chunk in target_blocks(
                audio, options.get("sampleRate", TARGET_SAMPLE_RATE), 3200
            ):
                yield chunk
            committed = True
            yield json.dumps({"type": "input_audio_buffer.commit"})

        try:
            async with aclosing(
                speech_socket_frames(
                    ws_url,
                    outgoing(),
                    options.get("signal"),
                    self._final_timeout_ms,
                    headers=headers,
                )
            ) as frames:
                async for frame in frames:
                    event = frame.get("type")
                    if event == "session.created":
                        ready.set()
                    elif event == f"{_REALTIME_EVENT}.delta":
                        text = frame.get("delta")
                        if not isinstance(text, str):
                            text = frame.get("text")
                        if isinstance(text, str) and text:
                            yield {"type": "partial", "text": text}
                    elif event == f"{_REALTIME_EVENT}.completed":
                        text = frame.get("transcript")
                        if not isinstance(text, str):
                            text = frame.get("text")
                        result: FinalTranscription = {
                            "type": "final",
                            "text": text if isinstance(text, str) else "",
                        }
                        if words := _words(frame.get("words")):
                            result["words"] = words
                        yield result
                        if committed:
                            return
                    elif event == "error" or "error" in frame:
                        raise SpeechSocketError(
                            "NeMo-Speech realtime server returned an error"
                        )
        except SpeechSocketError as error:
            if error.status != 1000:
                yield {"type": "error", "message": str(error)}
