"""Speech providers checked against retrying local audio protocol receivers."""

import json
import os
import shutil
import subprocess
import threading
from base64 import b64encode
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.ai_speech import (
    AISpeech,
    SpeechSynthesizer,
    SpeechTranscriber,
    VoiceSpeechSynthesizer,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.elevenlabs_speech import ElevenLabsSpeech
from molecule_api.bonds.llm_speech import (
    LlmSpeech,
    audio_media_type,
    parse_speaker_lines,
)
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.speech_transports import (
    MoleculeSpeech,
    OpenAISpeech,
    SpeechServiceError,
)
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import create_app

_AUDIO = b"fixture audio data"
_TRANSCRIPT = {
    "text": "Fixture transcript",
    "language": "de",
    "duration": 1.5,
    "segments": [
        {"id": 0, "start": 0, "end": 1.5, "text": "Fixture transcript", "ignored": True}
    ],
    "words": [{"word": "Fixture", "start": 0, "end": 0.5}],
}


@pytest.fixture
def speech_receiver():
    requests = []
    retry = set()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _json(self, data, status=200, headers=None):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(json.dumps(data).encode())

        def _audio(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.end_headers()
            self.wfile.write(_AUDIO[:5])
            self.wfile.flush()
            self.wfile.write(_AUDIO[5:])

        def do_GET(self):
            secret = self.headers.get("xi-api-key")
            requests.append((self.path, secret, None))
            self._json(
                {
                    "voices": [
                        {
                            "voice_id": "fixture-voice",
                            "name": "Fixture",
                            "category": "premade",
                            "labels": {"language": "en"},
                            "preview_url": "https://example.test/preview",
                        }
                    ]
                }
            )

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            path = urlsplit(self.path).path
            secret = self.headers.get("Authorization") or self.headers.get("xi-api-key")
            if self.headers["Content-Type"].startswith("multipart/form-data"):
                content_type = self.headers["Content-Type"].encode()
                multipart = BytesParser(policy=policy.default).parsebytes(
                    b"Content-Type: "
                    + content_type
                    + b"\r\nMIME-Version: 1.0\r\n\r\n"
                    + raw,
                )
                form = {}
                for part in multipart.iter_parts():
                    field = part.get_param("name", header="content-disposition")
                    value = part.get_payload(decode=True)
                    form.setdefault(field, []).append(value.decode())
                    if field == "file":
                        form["filename"] = [part.get_filename()]
                requests.append((self.path, secret, form))
                if form.get("response_format") == ["vtt"]:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/vtt")
                    self.end_headers()
                    self.wfile.write(b"WEBVTT\n\nFixture subtitle")
                else:
                    self._json(_TRANSCRIPT)
                return
            data = json.loads(raw)
            requests.append((self.path, secret, data))
            if path == "/v1/audio/speech" or path.startswith("/v1/text-to-speech/"):
                if path not in retry:
                    retry.add(path)
                    self._json(
                        {"error": "test retry"},
                        status=429,
                        headers={"Retry-After": "0"},
                    )
                else:
                    self._audio()
            elif path.endswith("/synthesize"):
                self._json(
                    {"audio": b64encode(_AUDIO).decode(), "contentType": "audio/wav"}
                )
            else:
                self._json(_TRANSCRIPT)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


async def test_openai_audio_multipart_synthesis_and_retry_contract(speech_receiver):
    origin, requests = speech_receiver
    client = OpenAISpeech("fixture-openai", base_url=origin + "/v1")
    speech = AISpeech(BondRegistry())
    with pytest.raises(LookupError, match="AI speech provider"):
        speech.require_provider()
    speech.set_provider(client)
    assert isinstance(speech.require_provider(), SpeechSynthesizer)
    assert isinstance(speech.require_provider(), SpeechTranscriber)
    assert await client.synthesize(
        {
            "input": "Fixture words",
            "voice": "nova",
            "instructions": "Read aloud",
            "speed": 1.25,
            "responseFormat": "wav",
        }
    ) == {"audio": _AUDIO, "contentType": "audio/wav"}
    assert (
        requests[0]
        == requests[1]
        == (
            "/v1/audio/speech",
            "Bearer fixture-openai",
            {
                "input": "Fixture words",
                "voice": "nova",
                "model": "tts-1",
                "response_format": "wav",
                "speed": 1.25,
                "instructions": "Read aloud",
            },
        )
    )
    transcript = await client.transcribe(
        {
            "audio": _AUDIO,
            "filename": "fixture.ogg",
            "language": "de",
            "temperature": 0,
            "timestampGranularity": "both",
            "prompt": "Hint",
        }
    )
    assert transcript["words"] == _TRANSCRIPT["words"]
    assert transcript["segments"] == [
        {"id": 0, "start": 0, "end": 1.5, "text": "Fixture transcript"}
    ]
    assert requests[2] == (
        "/v1/audio/transcriptions",
        "Bearer fixture-openai",
        {
            "file": [_AUDIO.decode()],
            "filename": ["fixture.ogg"],
            "model": ["whisper-1"],
            "response_format": ["verbose_json"],
            "temperature": ["0"],
            "language": ["de"],
            "prompt": ["Hint"],
            "timestamp_granularities[]": ["word", "segment"],
        },
    )
    result = await client.translate({"audio": _AUDIO})
    assert "words" not in result
    assert requests[3][0] == "/v1/audio/translations"
    subtitle = await client.transcribe({"audio": _AUDIO, "responseFormat": "vtt"})
    assert subtitle == {"text": "WEBVTT\n\nFixture subtitle"}
    with pytest.raises(SpeechServiceError) as missing:
        await OpenAISpeech("", base_url=origin).synthesize({"input": "Empty key"})
    assert missing.value.status == 401


async def test_elevenlabs_binary_streams_and_voice_listing(speech_receiver):
    origin, requests = speech_receiver
    client = ElevenLabsSpeech("fixture-elevenlabs", base_url=origin)
    assert isinstance(client, VoiceSpeechSynthesizer)
    request = {
        "text": "Fixture audio",
        "voiceId": "voice with space",
        "outputFormat": "pcm_16000",
        "languageCode": "en",
        "useSpeakerBoost": False,
        "speed": 0.95,
    }
    output = await client.synthesize_speech(request)
    assert output == {"audio": _AUDIO, "contentType": "audio/pcm"}
    assert (
        b"".join([chunk async for chunk in client.synthesize_stream(request)]) == _AUDIO
    )
    voices = await client.list_voices()
    assert voices == [
        {
            "name": "Fixture",
            "voiceId": "fixture-voice",
            "category": "premade",
            "labels": {"language": "en"},
            "previewUrl": "https://example.test/preview",
        }
    ]
    assert len(requests) == 5
    expected_settings = {
        "stability": 0.5,
        "similarity_boost": 0.75,
        "use_speaker_boost": False,
        "speed": 0.95,
    }
    for index, (url, key, body) in enumerate(requests[:4]):
        parsed = urlsplit(url)
        expected = "/v1/text-to-speech/voice%20with%20space" + (
            "/stream" if index >= 2 else ""
        )
        assert parsed.path == expected and parse_qs(parsed.query) == {
            "output_format": ["pcm_16000"]
        }
        assert (
            key == "fixture-elevenlabs" and body["voice_settings"] == expected_settings
        )
    assert requests[-1] == ("/v1/voices", "fixture-elevenlabs", None)


async def test_molecule_hosted_speech_and_base64_representation(speech_receiver):
    origin, requests = speech_receiver
    client = MoleculeSpeech("fixture-speech", services_url=origin + "/api/v1/services")
    result = await client.synthesize(
        {"input": "Speak", "instructions": "Not supported by this model"}
    )
    assert result == {"audio": _AUDIO, "contentType": "audio/wav"}
    transcript = await client.transcribe(
        {"audio": _AUDIO, "filename": "test.wav", "temperature": 0.1}
    )
    assert transcript["text"] == _TRANSCRIPT["text"]
    assert requests == [
        (
            "/api/v1/services/speech/synthesize",
            "Bearer fixture-speech",
            {"input": "Speak", "voice": "alloy", "model": "tts-1"},
        ),
        (
            "/api/v1/services/speech/transcribe",
            "Bearer fixture-speech",
            {"audio": b64encode(_AUDIO).decode(), "filename": "test.wav"},
        ),
    ]
    with pytest.raises(MoleculeServiceError) as too_large:
        await client.transcribe({"audio": b"x" * (12 * 1024 * 1024 + 1)})
    assert too_large.value.status == 413


async def test_model_speech_requests_audio_capability_and_speaker_labels():
    class SampleModel:
        name = "fixture-model"
        received = None

        async def chat(self, params):
            self.received = params
            yield {
                "type": "text",
                "content": "```text\n**speaker_01**: Hello\ncontinued\nSpeaker-2: Yes\n```",
            }

    bonds, model = BondRegistry(), SampleModel()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("ai", model)
    AISpeech(bonds).set_provider(LlmSpeech())
    create_app(bonds, [])
    speech = AISpeech(bonds).require_provider()
    assert isinstance(speech, SpeechTranscriber)
    result = await speech.transcribe(
        {
            "audio": _AUDIO,
            "filename": "sample.OGG",
            "language": "de",
            "maxSpeakers": 2,
            "diarize": True,
            "prompt": "Fixture names",
        }
    )
    assert result == {
        "language": "de",
        "text": "Hello continued\nYes",
        "segments": [
            {
                "id": 0,
                "start": 0,
                "end": 0,
                "text": "Hello continued",
                "speaker": "speaker_1",
            },
            {"id": 1, "start": 0, "end": 0, "text": "Yes", "speaker": "speaker_2"},
        ],
    }
    content = model.received["messages"][0]["content"]
    assert content[0] == {
        "type": "audio",
        "mediaType": "audio/ogg",
        "data": b64encode(_AUDIO).decode(),
    }
    assert "Fixture names" in content[1]["text"]
    assert "at most 2 speakers" in model.received["system"]
    with pytest.raises(ValueError, match="subtitles"):
        await speech.transcribe({"audio": _AUDIO, "responseFormat": "srt"})


def test_model_speech_helpers_match_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-speech/llm/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("Original TypeScript speech helpers are required")
    fixtures = [
        "speaker_3: A\ntext\n**SPEAKER_04**: B",
        "Unlabelled",
        "Heading\nspeaker 0: One",
    ]
    names = ["a.OPUS", "sample.mp4", "x.oga", "plain"]
    result = subprocess.run(
        [
            node,
            "--experimental-transform-types",
            "--input-type=module",
            "-e",
            """
            import { registerHooks } from 'node:module'
            import { readFileSync } from 'node:fs'
            registerHooks({ resolve(specifier, context, next) {
              if (specifier === '@molecule/api-ai')
                return { url: 'data:text/javascript,export const requireProvider=()=>null', shortCircuit: true }
              if (specifier === './prompt.js') return next('./prompt.ts', context)
              return next(specifier, context)
            }})
            const { parseSpeakerLines, audioMediaType } = await import(process.argv[1])
            const { fixtures, names } = JSON.parse(readFileSync(0, 'utf8'))
            console.log(JSON.stringify([fixtures.map(parseSpeakerLines), names.map(audioMediaType)]))
            """,
            source.as_uri(),
        ],
        input=json.dumps({"fixtures": fixtures, "names": names}),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert [
        [parse_speaker_lines(value) for value in fixtures],
        [audio_media_type(name) for name in names],
    ] == json.loads(result.stdout)


@pytest.mark.parametrize(
    ("key", "factory"),
    (("OPENAI_API_KEY", OpenAISpeech), ("MOLECULE_API_KEY", MoleculeSpeech)),
)
async def test_live_synthesis_when_configured(key, factory):
    if not os.getenv(key):
        pytest.skip(f"{key} is unavailable")
    result = await factory().synthesize(
        {"input": "The train arrives at noon.", "responseFormat": "mp3"}
    )
    assert len(result["audio"]) > 50


async def test_live_elevenlabs_voice_listing_when_configured():
    if not os.getenv("ELEVENLABS_API_KEY"):
        pytest.skip("ELEVENLABS_API_KEY is unavailable")
    assert await ElevenLabsSpeech().list_voices()
