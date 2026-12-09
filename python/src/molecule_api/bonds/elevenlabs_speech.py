"""ElevenLabs audio synthesis, streaming, and voice discovery."""

import asyncio
import os
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from urllib.parse import quote

import httpx

from molecule_api.ai_speech import SpeechParams, SpeechResult, VoiceInfo
from molecule_api.bonds.json_http import _retry_after
from molecule_api.bonds.speech_transports import SpeechServiceError
from molecule_api.secrets import SecretDefinition

_CONTENT_TYPES = {
    "mp3_44100_128": "audio/mpeg",
    "mp3_44100_192": "audio/mpeg",
    "mp3_22050_32": "audio/mpeg",
    "pcm_16000": "audio/pcm",
    "pcm_22050": "audio/pcm",
    "pcm_24000": "audio/pcm",
    "pcm_44100": "audio/pcm",
    "ulaw_8000": "audio/basic",
    "opus": "audio/opus",
    "aac": "audio/aac",
    "flac": "audio/flac",
}
_RETRIES = 3


class ElevenLabsSpeech:
    name = "elevenlabs"
    secret_definitions = (
        SecretDefinition(
            "ELEVENLABS_API_KEY",
            "ElevenLabs API key.",
            help_url="https://elevenlabs.io/app/settings/api-keys",
        ),
        SecretDefinition(
            "ELEVENLABS_BASE_URL",
            "Optional ElevenLabs endpoint override.",
            required=False,
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        default_voice_id: str = "JBFqnCBsd6RMkjVDRZzb",
        default_model: str = "eleven_multilingual_v2",
        default_output_format: str = "mp3_44100_128",
        default_stability: float = 0.5,
        default_similarity_boost: float = 0.75,
        timeout: float = 120,
    ) -> None:
        self._api_key = (
            api_key if api_key is not None else os.getenv("ELEVENLABS_API_KEY")
        )
        endpoint = (
            base_url or os.getenv("ELEVENLABS_BASE_URL") or "https://api.elevenlabs.io"
        ).rstrip("/")
        self._root = endpoint if endpoint.endswith("/v1") else f"{endpoint}/v1"
        self._voice, self._model, self._format = (
            default_voice_id,
            default_model,
            default_output_format,
        )
        self._stability, self._similarity = default_stability, default_similarity_boost
        self._timeout = timeout

    def _body(self, params: SpeechParams) -> dict[str, object]:
        settings: dict[str, object] = {
            "stability": params.get("stability", self._stability),
            "similarity_boost": params.get("similarityBoost", self._similarity),
        }
        if "style" in params:
            settings["style"] = params["style"]
        if "useSpeakerBoost" in params:
            settings["use_speaker_boost"] = params["useSpeakerBoost"]
        if "speed" in params:
            settings["speed"] = params["speed"]
        body: dict[str, object] = {
            "text": params["text"],
            "model_id": params.get("model", self._model),
            "voice_settings": settings,
        }
        if language := params.get("languageCode"):
            body["language_code"] = language
        return body

    @asynccontextmanager
    async def _response(
        self,
        path: str,
        *,
        body: Mapping[str, object] | None = None,
        output_format: str | None = None,
    ) -> AsyncIterator[httpx.Response]:
        if not self._api_key:
            raise SpeechServiceError("ELEVENLABS_API_KEY is not configured", 401)
        method = "POST" if body is not None else "GET"
        query = {"output_format": output_format} if output_format is not None else None
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            for attempt in range(_RETRIES + 1):
                try:
                    async with client.stream(
                        method,
                        f"{self._root}/{path}",
                        headers={"xi-api-key": self._api_key},
                        json=body,
                        params=query,
                    ) as response:
                        if response.is_success:
                            yield response
                            return
                        if (
                            response.status_code not in {429, 503}
                            or attempt == _RETRIES
                        ):
                            raise SpeechServiceError(
                                "ElevenLabs request failed", response.status_code
                            )
                        delay = _retry_after(response.headers.get("Retry-After"))
                except httpx.HTTPError:
                    raise SpeechServiceError("ElevenLabs request failed") from None
                await asyncio.sleep(min(delay, 60) if delay is not None else 2**attempt)

    async def synthesize_speech(self, params: SpeechParams) -> SpeechResult:
        voice = quote(params["voiceId"] or self._voice, safe="")
        output = params.get("outputFormat", self._format)
        async with self._response(
            f"text-to-speech/{voice}",
            body=self._body(params),
            output_format=output,
        ) as response:
            return {
                "audio": await response.aread(),
                "contentType": _CONTENT_TYPES.get(output, "audio/mpeg"),
            }

    async def synthesize_stream(self, params: SpeechParams) -> AsyncIterator[bytes]:
        voice = quote(params["voiceId"] or self._voice, safe="")
        output = params.get("outputFormat", self._format)
        async with self._response(
            f"text-to-speech/{voice}/stream",
            body=self._body(params),
            output_format=output,
        ) as response:
            async for chunk in response.aiter_bytes():
                yield chunk

    async def list_voices(self) -> list[VoiceInfo]:
        async with self._response("voices") as response:
            try:
                await response.aread()
                body = response.json()
            except ValueError:
                raise SpeechServiceError(
                    "ElevenLabs returned an invalid voice catalog"
                ) from None
        rows = body.get("voices") if isinstance(body, Mapping) else None
        if not isinstance(rows, list):
            raise SpeechServiceError("ElevenLabs returned an invalid voice catalog")
        result: list[VoiceInfo] = []
        for item in rows:
            if not isinstance(item, Mapping) or not all(
                isinstance(item.get(key), str) for key in ("voice_id", "name")
            ):
                continue
            voice: VoiceInfo = {"voiceId": item["voice_id"], "name": item["name"]}
            if isinstance(item.get("category"), str):
                voice["category"] = item["category"]
            if isinstance(item.get("labels"), dict):
                voice["labels"] = item["labels"]
            if isinstance(item.get("preview_url"), str):
                voice["previewUrl"] = item["preview_url"]
            result.append(voice)
        return result
