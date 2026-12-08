"""OpenAI multipart audio and Molecule hosted speech contracts."""

import asyncio
import os
from base64 import b64decode, b64encode
from collections.abc import Mapping
from typing import cast

import httpx

from molecule_api.ai_speech import (
    SynthesizeParams,
    SynthesizeResult,
    TranscribeParams,
    TranscribeResult,
    TranscriptionSegment,
    TranscriptionWord,
    TranslateParams,
    TranslateResult,
    TTSAudioFormat,
)
from molecule_api.bonds.json_http import _retry_after
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.js_values import js_string
from molecule_api.secrets import SecretDefinition

_FORMAT_CONTENT_TYPES = {
    "mp3": "audio/mpeg",
    "opus": "audio/opus",
    "aac": "audio/aac",
    "flac": "audio/flac",
    "wav": "audio/wav",
    "pcm": "audio/pcm",
}
_RETRYABLE = {429, 503, 529}
_PLAIN_AUDIO_TEXT = {"text", "srt", "vtt"}
_MAX_RETRIES = 3
SPEECH_SERVICE_LIMITS = {"maxTranscribeBytes": 12 * 1024 * 1024}


class SpeechServiceError(RuntimeError):
    def __init__(
        self, message: str, status: int | None = None, *, error_key: str | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_key = error_key


def _transcript(
    value: object,
    *,
    include_words: bool,
) -> TranscribeResult:
    if not isinstance(value, Mapping) or not isinstance(value.get("text"), str):
        raise SpeechServiceError("The audio service returned no transcript")
    result: TranscribeResult = {"text": value["text"]}
    if isinstance(value.get("language"), str):
        result["language"] = value["language"]
    if isinstance(value.get("duration"), (int, float)):
        result["duration"] = value["duration"]
    segments = value.get("segments")
    if isinstance(segments, list):
        result["segments"] = [
            cast(
                TranscriptionSegment,
                {key: segment[key] for key in ("id", "start", "end", "text")},
            )
            for segment in segments
            if isinstance(segment, Mapping)
            and all(key in segment for key in ("id", "start", "end", "text"))
        ]
    words = value.get("words")
    if include_words and isinstance(words, list):
        result["words"] = [
            cast(
                TranscriptionWord, {key: word[key] for key in ("word", "start", "end")}
            )
            for word in words
            if isinstance(word, Mapping)
            and all(key in word for key in ("word", "start", "end"))
        ]
    return result


class OpenAISpeech:
    name = "openai"
    secret_definitions = (
        SecretDefinition(
            "OPENAI_API_KEY",
            "OpenAI API key.",
            help_url="https://platform.openai.com/api-keys",
        ),
        SecretDefinition(
            "OPENAI_BASE_URL",
            "Optional OpenAI-compatible endpoint override.",
            required=False,
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        default_tts_model: str = "tts-1",
        default_stt_model: str = "whisper-1",
        default_voice: str = "alloy",
        default_response_format: TTSAudioFormat = "mp3",
        default_speed: float = 1,
        timeout: float = 120,
    ) -> None:
        self._api_key = api_key if api_key is not None else os.getenv("OPENAI_API_KEY")
        endpoint = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        self._root = endpoint if endpoint.endswith("/v1") else f"{endpoint}/v1"
        self._tts_model, self._stt_model = default_tts_model, default_stt_model
        self._voice, self._format, self._speed = (
            default_voice,
            default_response_format,
            default_speed,
        )
        self._timeout = timeout

    async def _post(
        self,
        operation: str,
        *,
        payload: Mapping[str, object] | None = None,
        form: Mapping[str, str | list[str]] | None = None,
        audio: tuple[str, bytes, str] | None = None,
    ) -> httpx.Response:
        if not self._api_key:
            raise SpeechServiceError("OPENAI_API_KEY is not configured", 401)
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            for attempt in range(_MAX_RETRIES + 1):
                try:
                    response = await client.post(
                        f"{self._root}/audio/{operation}",
                        headers={"Authorization": f"Bearer {self._api_key}"},
                        json=payload,
                        data=form,
                        files={"file": audio} if audio is not None else None,
                    )
                except httpx.HTTPError:
                    raise SpeechServiceError("OpenAI speech request failed") from None
                if response.is_success:
                    return response
                if response.status_code not in _RETRYABLE or attempt == _MAX_RETRIES:
                    raise SpeechServiceError(
                        "OpenAI speech request failed", response.status_code
                    )
                retry = _retry_after(response.headers.get("Retry-After"))
                await asyncio.sleep(min(retry, 60) if retry is not None else 2**attempt)
        raise RuntimeError("OpenAI speech retry loop did not return")

    async def synthesize(self, params: SynthesizeParams) -> SynthesizeResult:
        audio_format = params.get("responseFormat", self._format)
        payload = {
            "input": params["input"],
            "voice": params.get("voice", self._voice),
            "model": params.get("model", self._tts_model),
            "response_format": audio_format,
            "speed": params.get("speed", self._speed),
        }
        if "instructions" in params:
            payload["instructions"] = params["instructions"]
        response = await self._post("speech", payload=payload)
        return {
            "audio": response.content,
            "contentType": _FORMAT_CONTENT_TYPES.get(
                audio_format,
                response.headers.get("Content-Type", "application/octet-stream"),
            ),
        }

    async def _recognize(
        self,
        params: TranscribeParams | TranslateParams,
        *,
        translation: bool,
    ) -> TranscribeResult:
        audio_format = params.get("responseFormat", "verbose_json")
        form: dict[str, str | list[str]] = {
            "model": params.get("model", self._stt_model),
            "response_format": audio_format,
        }
        if "prompt" in params:
            form["prompt"] = params["prompt"]
        if "temperature" in params:
            form["temperature"] = js_string(params["temperature"])
        if not translation:
            transcription = cast(TranscribeParams, params)
            if "language" in transcription:
                form["language"] = transcription["language"]
            granularities = transcription.get("timestampGranularity")
            if granularities == "both":
                form["timestamp_granularities[]"] = ["word", "segment"]
            elif granularities in ("word", "segment"):
                form["timestamp_granularities[]"] = [granularities]
        response = await self._post(
            "translations" if translation else "transcriptions",
            form=form,
            audio=(
                params.get("filename", "audio.wav"),
                params["audio"],
                "application/octet-stream",
            ),
        )
        if audio_format in _PLAIN_AUDIO_TEXT:
            return {"text": response.text}
        try:
            body = response.json()
        except ValueError:
            raise SpeechServiceError(
                "The audio service returned invalid JSON", response.status_code
            ) from None
        return _transcript(body, include_words=not translation)

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        return await self._recognize(params, translation=False)

    async def translate(self, params: TranslateParams) -> TranslateResult:
        return await self._recognize(params, translation=True)


_SPEECH_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:speech scope.",
    402: "The project's included speech allowance is exhausted.",
    413: "Audio uploads are limited to 12 MB per transcription.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The hosted speech service is temporarily unavailable.",
}


class MoleculeSpeech:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        api_key: str | None = None,
        *,
        services_url: str | None = None,
        default_voice: str = "alloy",
        default_tts_model: str = "tts-1",
        timeout_ms: float = 120_000,
    ) -> None:
        self._voice, self._model = default_voice, default_tts_model
        self._client = HostedMoleculeClient(
            "speech",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_SPEECH_HINTS,
            max_bytes=32 * 1024 * 1024,
        )

    async def synthesize(self, params: SynthesizeParams) -> SynthesizeResult:
        payload: dict[str, object] = {
            "input": params["input"],
            "voice": params.get("voice", self._voice),
            "model": params.get("model", self._model),
        }
        if response_format := params.get("responseFormat"):
            payload["responseFormat"] = response_format
        if speed := params.get("speed"):
            payload["speed"] = speed
        response = await self._client.post("synthesize", payload)
        audio, content_type = response.get("audio"), response.get("contentType")
        try:
            if not isinstance(audio, str) or not isinstance(content_type, str):
                raise TypeError("Expected encoded audio and a content type")
            return {
                "audio": b64decode(audio, validate=True),
                "contentType": content_type,
            }
        except (TypeError, ValueError):
            raise MoleculeServiceError(
                "The speech service returned invalid audio.",
                502,
                "hostedServices.error.invalidResponse",
            ) from None

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        audio = params["audio"]
        if len(audio) > SPEECH_SERVICE_LIMITS["maxTranscribeBytes"]:
            raise MoleculeServiceError(
                _SPEECH_HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        supplied: Mapping[str, object] = params
        options = {
            key: supplied[key]
            for key in ("filename", "model", "language", "prompt")
            if supplied.get(key)
        }
        payload = await self._client.post(
            "transcribe", {"audio": b64encode(audio).decode("ascii"), **options}
        )
        if not isinstance(payload.get("text"), str):
            raise MoleculeServiceError(
                "The speech service returned no transcription.",
                502,
                "hostedServices.error.invalidResponse",
            )
        return cast(TranscribeResult, payload)
