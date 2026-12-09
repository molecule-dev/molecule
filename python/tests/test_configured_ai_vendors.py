"""Opt-in live checks for the configured AI vendor sandbox accounts."""

import asyncio
import base64
import binascii
import io
import logging
import math
import os
import re
import shutil
import subprocess
import wave
from contextlib import asynccontextmanager
from functools import partial
from urllib.parse import quote
from uuid import uuid4

import httpx
import pytest
from molecule_api.bonds.anthropic_ai import AnthropicAI
from molecule_api.bonds.content_classifiers import OpenAIContentClassifier
from molecule_api.bonds.deepl_translation import DeepLTranslation
from molecule_api.bonds.elevenlabs_speech import ElevenLabsSpeech
from molecule_api.bonds.gemini_ai import GoogleAI
from molecule_api.bonds.gemini_embeddings import GeminiEmbeddings
from molecule_api.bonds.google_translation import GoogleTranslation
from molecule_api.bonds.llm_translation import LlmTranslation
from molecule_api.bonds.minimax_images import MiniMaxImageGeneration
from molecule_api.bonds.minimax_video import MinimaxVideo, MinimaxVideoError
from molecule_api.bonds.openai_ai import OpenAIChat
from molecule_api.bonds.openai_embeddings import OpenAIEmbeddings
from molecule_api.bonds.openai_images import OpenAIImageGeneration
from molecule_api.bonds.speech_transports import OpenAISpeech
from molecule_api.bonds.translation_wire import TranslationRequestError
from molecule_api.bonds.vendor_ai import (
    AlibabaAI,
    DeepSeekAI,
    MiniMaxAI,
    MoonshotAI,
    XaiAI,
    ZhipuAI,
)

pytestmark = pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_VENDOR_AI_LIVE") != "1",
    reason="Set MOLECULE_TEST_VENDOR_AI_LIVE=1 to run live AI vendor checks",
)

OPENAI = "https://api.openai.com"
GOOGLE_AI = "https://generativelanguage.googleapis.com/v1beta"
MINIMAX = "https://api.minimax.io"
ELEVENLABS = "https://api.elevenlabs.io"
TEXT = "The blue train arrives at noon."


@pytest.fixture(autouse=True)
def suppress_vendor_logging():
    previous = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    yield
    logging.disable(previous)


def require_credentials(*names):
    missing = [name for name in names if not os.getenv(name)]
    if missing:
        pytest.skip(f"Missing credential variables: {', '.join(missing)}")


def require(condition, detail):
    if not condition:
        pytest.fail(detail, pytrace=False)


@asynccontextmanager
async def checked_vendor(timeout=90):
    """Keep raw request, response, and exception content out of pytest output."""
    try:
        async with asyncio.timeout(timeout):
            yield
    except Exception as error:
        status = getattr(error, "status", None)
        suffix = f" (HTTP {status})" if type(status) is int else ""
        pytest.fail(
            f"Live vendor operation failed: {type(error).__name__}{suffix}",
            pytrace=False,
        )


@asynccontextmanager
async def provider_instance(provider):
    try:
        yield provider
    finally:
        close = getattr(provider, "close", None)
        if close:
            await close()


def flite_wav(text):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("FFmpeg with libflite is required for the synthetic speech fixture")
    audio = subprocess.run(
        [
            ffmpeg,
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"flite=text={text}:voice=slt",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
        ],
        capture_output=True,
        check=True,
        timeout=15,
    ).stdout
    wav = io.BytesIO()
    with wave.open(wav, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(16000)
        writer.writeframes(audio)
    return wav.getvalue()


@pytest.mark.parametrize(
    ("name", "credential", "provider", "base_url"),
    [
        ("openai", "OPENAI_API_KEY", OpenAIChat, OPENAI),
        ("anthropic", "ANTHROPIC_API_KEY", AnthropicAI, "https://api.anthropic.com"),
        ("google", "GOOGLE_AI_API_KEY", GoogleAI, GOOGLE_AI),
        ("alibaba", "DASHSCOPE_API_KEY", AlibabaAI, AlibabaAI.default_base),
        ("deepseek", "DEEPSEEK_API_KEY", DeepSeekAI, DeepSeekAI.default_base),
        ("minimax", "MINIMAX_API_KEY", MiniMaxAI, MINIMAX),
        ("moonshot", "MOONSHOT_API_KEY", MoonshotAI, MoonshotAI.default_base),
        ("xai", "XAI_API_KEY", XaiAI, XaiAI.default_base),
        ("zhipu", "ZHIPU_API_KEY", ZhipuAI, ZhipuAI.default_base),
    ],
    ids=[
        "openai",
        "anthropic",
        "google",
        "alibaba",
        "deepseek",
        "minimax",
        "moonshot",
        "xai",
        "zhipu",
    ],
)
async def test_live_chat_returns_input_sensitive_completions(
    name, credential, provider, base_url
):
    require_credentials(credential)
    options = {"base_url": base_url, "timeout_ms": 20_000}
    if name == "openai":
        options["api"] = "responses"
    async with checked_vendor(), provider_instance(provider(**options)) as subject:
        for stream, expected in ((False, "cerulean"), (True, "blue")):
            statuses = []
            events = [
                event
                async for event in subject.chat(
                    {
                        "messages": [
                            {
                                "role": "user",
                                "content": f"Reply with the single word {expected}.",
                            }
                        ],
                        "stream": stream,
                        "maxTokens": 512 if name == "xai" else 256,
                        "requestId": f"py-{uuid4().hex}",
                        "onProviderHttpError": lambda status, _detail: statuses.append(
                            status
                        ),
                    }
                )
            ]
            require(
                not any(event["type"] == "error" for event in events),
                f"{name} chat returned an error, HTTP statuses {statuses}",
            )
            text = "".join(
                event["content"] for event in events if event["type"] == "text"
            )
            require(
                expected in text.casefold(),
                f"{name} chat did not match the requested color",
            )
            done = next((event for event in events if event["type"] == "done"), None)
            require(done is not None, f"{name} chat did not complete")
            require(
                done["usage"]["inputTokens"] > 0 and done["usage"]["outputTokens"] > 0,
                f"{name} chat did not report token usage",
            )


async def test_live_openai_rejects_dummy_credential():
    require_credentials("OPENAI_API_KEY")
    statuses = []
    async with (
        checked_vendor(),
        provider_instance(
            OpenAIChat(
                base_url=OPENAI,
                api="responses",
                api_key="py-invalid-fixture-key",
                timeout_ms=10_000,
            )
        ) as subject,
    ):
        events = [
            event
            async for event in subject.chat(
                {
                    "messages": [
                        {"role": "user", "content": "Reply with the single word blue."}
                    ],
                    "stream": False,
                    "maxTokens": 32,
                    "onProviderHttpError": lambda status, _detail: statuses.append(
                        status
                    ),
                }
            )
        ]
        require(
            statuses == [401] and any(event["type"] == "error" for event in events),
            "OpenAI did not reject the dummy credential with HTTP 401",
        )


@pytest.mark.parametrize(
    ("credential", "provider", "base_url"),
    [
        ("OPENAI_API_KEY", OpenAIEmbeddings, OPENAI),
        ("GOOGLE_AI_API_KEY", GeminiEmbeddings, GOOGLE_AI),
    ],
    ids=["openai", "gemini"],
)
async def test_live_configured_embeddings(credential, provider, base_url):
    require_credentials(credential)
    async with checked_vendor():
        vectors = (
            await provider(base_url=base_url).embed(
                {"input": [TEXT, "A red car crossed the road."]}
            )
        )["embeddings"]
        require(
            len(vectors) == 2 and len(vectors[0]) == len(vectors[1]) > 0,
            "Embedding shapes did not match",
        )
        require(
            all(math.isfinite(value) for vector in vectors for value in vector),
            "Embedding includes a nonfinite value",
        )
        require(
            vectors[0] != vectors[1],
            "Distinct embedding inputs produced identical vectors",
        )


async def test_live_openai_moderation():
    require_credentials("OPENAI_API_KEY")
    async with checked_vendor():
        result = await OpenAIContentClassifier(base_url=OPENAI).check(TEXT)
        require(
            result["flagged"] is False,
            "The benign moderation fixture was unexpectedly flagged",
        )


async def test_live_openai_speech_synthesis():
    require_credentials("OPENAI_API_KEY")
    async with checked_vendor():
        audio = (
            await OpenAISpeech(base_url=OPENAI).synthesize(
                {"input": TEXT, "model": "gpt-4o-mini-tts", "responseFormat": "wav"}
            )
        )["audio"]
        require(
            len(audio) > 44 and audio.startswith(b"RIFF"),
            "OpenAI did not return WAV audio",
        )


async def test_live_openai_speech_transcription_and_translation():
    require_credentials("OPENAI_API_KEY")
    transcripts = []
    async with checked_vendor():
        speech = OpenAISpeech(base_url=OPENAI)
        for sentence, expected in (
            ("Hello world", "hello"),
            ("There is a dog in the garden", "dog"),
        ):
            fixture = {
                "audio": flite_wav(sentence),
                "filename": f"py-{uuid4().hex}.wav",
                "model": "whisper-1",
            }
            output = await speech.transcribe({**fixture, "language": "en"})
            require(
                expected in output["text"].casefold(),
                "OpenAI transcription missed the synthetic input phrase",
            )
            transcripts.append(output["text"])
        require(
            transcripts[0] != transcripts[1],
            "OpenAI returned the same transcript for varying audio inputs",
        )
        output = await speech.translate(fixture)
        require(
            "dog" in output["text"].casefold(),
            "OpenAI audio translation missed the synthetic input phrase",
        )


async def test_live_elevenlabs_lists_voices():
    require_credentials("ELEVENLABS_API_KEY")
    async with checked_vendor():
        voices = await ElevenLabsSpeech(base_url=ELEVENLABS, timeout=25).list_voices()
        require(
            bool(voices)
            and all(voice["voiceId"] and voice["name"] for voice in voices),
            "ElevenLabs did not return a usable voice catalog",
        )


async def test_live_elevenlabs_synthesizes_and_removes_history(monkeypatch):
    require_credentials("ELEVENLABS_API_KEY")
    original = httpx.AsyncHTTPTransport.handle_async_request
    items = set()

    async def record_history(self, request):
        response = await original(self, request)
        if request.url.host == "api.elevenlabs.io" and request.method == "POST":
            identifier = response.headers.get("history-item-id", "")
            if re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier):
                items.add(identifier)
        return response

    monkeypatch.setattr(
        httpx.AsyncHTTPTransport, "handle_async_request", record_history
    )
    async with checked_vendor():
        try:
            payload = await ElevenLabsSpeech(
                base_url=ELEVENLABS, timeout=25
            ).synthesize_speech(
                {
                    "text": f"py-{uuid4().hex[:12]}: {TEXT}",
                    "voiceId": "",
                }
            )
            require(
                len(payload["audio"]) > 50 and payload["contentType"] == "audio/mpeg",
                "ElevenLabs did not return MP3 audio",
            )
        finally:
            async with httpx.AsyncClient(timeout=10) as client:
                for item in items:
                    response = await client.delete(
                        f"{ELEVENLABS}/v1/history/{item}",
                        headers={"xi-api-key": os.environ["ELEVENLABS_API_KEY"]},
                    )
                    require(
                        response.status_code in {200, 204, 404},
                        f"ElevenLabs history cleanup returned HTTP {response.status_code}",
                    )


@pytest.mark.parametrize("name", ["openai", "minimax"])
async def test_live_inline_image_generation(name):
    if name == "openai":
        require_credentials("OPENAI_API_KEY")
        factory = partial(
            OpenAIImageGeneration, base_url=OPENAI, default_model="gpt-image-2"
        )
    else:
        require_credentials("MINIMAX_API_KEY")
        factory = partial(MiniMaxImageGeneration, base_url=MINIMAX)
    async with checked_vendor(), provider_instance(factory()) as subject:
        result = await subject.generate(
            {
                "prompt": "A single blue ball on a plain white background.",
                "responseFormat": "base64",
                "n": 1,
            }
        )
        require(len(result["images"]) == 1, f"{name} did not return one image")
        item = result["images"][0]
        try:
            data = item.get("data") or base64.b64decode(item["base64"], validate=True)
        except (binascii.Error, KeyError):
            pytest.fail(f"{name} did not return a base64 image", pytrace=False)
        require(
            data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"RIFF")),
            f"{name} inline image format was invalid",
        )


async def test_live_minimax_video_rejects_unknown_task():
    require_credentials("MINIMAX_API_KEY")
    async with checked_vendor():
        try:
            await MinimaxVideo(base_url=MINIMAX).get_status(f"py-{uuid4().hex}")
        except MinimaxVideoError as error:
            require(
                error.status in {400, 404},
                f"MiniMax unknown task returned HTTP {error.status}",
            )
        else:
            pytest.fail(
                "MiniMax unexpectedly returned a task for the unique unknown ID",
                pytrace=False,
            )


async def test_live_minimax_video_generates_and_deletes_task():
    require_credentials("MINIMAX_API_KEY")
    async with checked_vendor(timeout=390):
        subject = MinimaxVideo(base_url=MINIMAX, timeout=30)
        job = await subject.generate(
            {
                "model": "MiniMax-H3-Lite",
                "prompt": f"py-{uuid4().hex[:12]}: A blue ball on a plain white table.",
                "width": 854,
                "height": 480,
                "durationSeconds": 4,
                "generateAudio": False,
            }
        )
        job_id = job["id"]
        try:
            async with asyncio.timeout(240):
                while True:
                    status = await subject.get_status(job_id)
                    if status["status"] in {"completed", "failed"}:
                        break
                    await asyncio.sleep(4)
            require(status["status"] == "completed", "MiniMax video generation failed")
            require(
                status["result"]["mimeType"] == "video/mp4",
                "MiniMax did not return MP4 video metadata",
            )
            require(
                httpx.URL(status["result"]["url"]).scheme == "https",
                "MiniMax did not return an HTTPS video URL",
            )
        finally:
            async with httpx.AsyncClient(timeout=10) as client:
                for attempt in range(10):
                    response = await client.delete(
                        f"{MINIMAX}/v2/video_generation/{quote(job_id, safe='')}",
                        headers={
                            "Authorization": f"Bearer {os.environ['MINIMAX_API_KEY']}"
                        },
                    )
                    if response.status_code in {200, 202, 204, 404}:
                        break
                    if attempt < 9:
                        await asyncio.sleep(4)
                else:
                    pytest.fail(
                        f"MiniMax video cleanup returned HTTP {response.status_code}",
                        pytrace=False,
                    )
            try:
                await subject.get_status(job_id)
            except MinimaxVideoError as error:
                require(
                    error.status in {400, 404},
                    f"MiniMax status after cleanup returned HTTP {error.status}",
                )
            else:
                pytest.fail(
                    "MiniMax still returned the test task after deletion", pytrace=False
                )


async def check_translation(subject):
    result = await subject.translate(
        {"text": TEXT, "sourceLang": "en", "targetLang": "de"}
    )
    require(len(result["translations"]) == 1, "Expected one translation")
    require(
        "zug" in result["translations"][0]["text"].casefold(),
        "Translation omitted the expected German fixture word",
    )


@pytest.mark.parametrize("name", ["google", "deepl"])
async def test_live_configured_translation(name, monkeypatch):
    if name == "google":
        require_credentials("GOOGLE_TRANSLATE_API_KEY")
        factory = partial(
            GoogleTranslation, base_url="https://translation.googleapis.com"
        )
    else:
        require_credentials("DEEPL_API_KEY")
        monkeypatch.delenv("DEEPL_BASE_URL", raising=False)
        factory = DeepLTranslation
    async with checked_vendor(), provider_instance(factory()) as subject:
        require(
            bool(await subject.get_supported_languages()),
            f"{name} translation did not return a language catalog",
        )
        try:
            await check_translation(subject)
        except TranslationRequestError as error:
            if name == "deepl" and error.status == 456:
                usage = await subject.get_usage()
                require(
                    usage["characterCount"] >= usage["characterLimit"],
                    "DeepL HTTP 456 did not match its reported usage limit",
                )
                pytest.skip(
                    "DeepL catalogs and usage responded, but translation reached the account quota (HTTP 456)"
                )
            raise


async def test_live_deepl_catalog_and_usage(monkeypatch):
    require_credentials("DEEPL_API_KEY")
    monkeypatch.delenv("DEEPL_BASE_URL", raising=False)
    async with checked_vendor():
        provider = DeepLTranslation()
        require(
            bool(await provider.get_supported_languages()),
            "DeepL did not return a language catalog",
        )
        usage = await provider.get_usage()
        require(
            isinstance(usage["characterCount"], int) and usage["characterLimit"] >= 0,
            "DeepL did not return normalized usage",
        )


@pytest.mark.parametrize("name", ["google", "openai"])
async def test_live_llm_translation_uses_provider_temperature_default(name):
    if name == "google":
        require_credentials("GOOGLE_AI_API_KEY")
        factory = partial(GoogleAI, base_url=GOOGLE_AI)
    else:
        require_credentials("OPENAI_API_KEY")
        factory = partial(OpenAIChat, base_url=OPENAI, api="responses")
    async with checked_vendor(), provider_instance(factory()) as model:
        await check_translation(LlmTranslation(ai=model))
