"""Exercise self-hosted recognition through a real WebSocket handshake."""

import asyncio
import json
import os
import shutil
import subprocess
import threading
import wave
from base64 import b64decode, b64encode
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from struct import pack
from uuid import UUID

import pytest
from molecule_api.bonds.nemo_speech import NemoSpeech, NemoSpeechError
from molecule_api.bonds.speech_pcm import (
    decode_wav,
    encode_wav,
    one_audio_chunk,
    target_blocks,
    wav_to_target_pcm,
)
from molecule_api.bonds.streaming_speech import (
    CONFUCIUS4_EOS,
    Audio8Speech,
    Confucius4Speech,
    Confucius4SpeechError,
    assert_target_delay,
    to_audio8_language,
)

serve = pytest.importorskip("websockets.asyncio.server").serve


def _address(server, path="/speech"):
    return f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}{path}"


async def _split(pcm):
    for begin in range(0, len(pcm), 1199):
        yield pcm[begin : begin + 1199]


async def _original_socket_transcription(
    service,
    config,
    chunk_options,
    batch_options,
    pcm,
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixture:
        return None
    return await run_original_provider(
        f"bonds/ai-speech/{service}",
        """
        const subject = provider.createProvider(data.config);
        const pcm = Buffer.from(data.pcm, 'base64');
        async function* chunks() {
          for (let start = 0; start < pcm.length; start += 1199)
            yield pcm.subarray(start, start + 1199);
        }
        const streamed = [];
        for await (const event of subject.transcribeStream(chunks(), data.chunkOptions))
          streamed.push(event);
        const buffered = await subject.transcribe({
          ...data.batchOptions, audio: Buffer.from(data.wav, 'base64'),
        });
        const settings = provider.toAudio8Language ? {
          language: provider.toAudio8Language('EN-US', 'zh'),
          defaultLanguage: provider.toAudio8Language('', 'zh'),
          delay: provider.assertTargetDelay(480),
        } : null;
        process.stdout.write(JSON.stringify({streamed, buffered, settings}));
        """,
        {
            "config": config,
            "chunkOptions": chunk_options,
            "batchOptions": batch_options,
            "pcm": b64encode(pcm).decode(),
            "wav": b64encode(encode_wav(pcm)).decode(),
        },
        fixtures=(fixture,),
    )


@pytest.mark.asyncio
async def test_pcm_matches_typescript_for_stream_boundaries_and_stereo():
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is needed for the original TypeScript oracle")
    pcm = b"".join(pack("<h", (n * 5587) % 65536 - 32768) for n in range(3901))
    second_channel = b"".join(pack("<h", n % 29 - 13) for n in range(3901))
    stereo = b"".join(
        pcm[n : n + 2] + second_channel[n : n + 2] for n in range(0, len(pcm), 2)
    )
    output = BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setparams((2, 2, 22_050, 0, "NONE", "not compressed"))
        audio.writeframes(stereo)
    wav = output.getvalue()
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-speech/audio8/src/pcm.ts"
    )
    program = """
const {toTargetBlocks, wavToTargetPcm} = await import(process.argv[1]);
const encode = (value) => Buffer.from(value).toString('base64');
const raw = Buffer.from(process.argv[2], 'base64');
async function* split() {
  for (let offset = 0; offset < raw.length; offset += 1199)
    yield raw.subarray(offset, offset + 1199);
}
const blocks = [];
for await (const block of toTargetBlocks(split(), 22050, 640)) blocks.push(encode(block));
console.log(JSON.stringify({blocks, wav: encode(wavToTargetPcm(Buffer.from(process.argv[3], 'base64')))}));
"""
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--experimental-transform-types",
            "--input-type=module",
            "-e",
            program,
            source.as_uri(),
            b64encode(pcm).decode(),
            b64encode(wav).decode(),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    original = json.loads(result.stdout)
    assert [block async for block in target_blocks(_split(pcm), 22_050, 640)] == [
        b64decode(block) for block in original["blocks"]
    ]
    assert wav_to_target_pcm(wav) == b64decode(original["wav"])
    with pytest.raises(ValueError, match="16-bit PCM WAV"):
        wav_to_target_pcm(b"not audio")


@pytest.mark.asyncio
async def test_audio8_header_incremental_results_and_buffered_transcription(
    run_original_provider,
    monkeypatch,
):
    pcm = pack("<h", 137) * 3500
    requests = []

    async def receive(socket):
        assert socket.request.path == "/v1/realtime"
        header = json.loads(await socket.recv())
        assert json.loads(await socket.recv()) == {
            "type": "input_audio_buffer.commit",
            "final": False,
        }
        blocks = []
        async for raw in socket:
            message = json.loads(raw)
            if message == {"type": "input_audio_buffer.commit", "final": True}:
                requests.append((header, blocks))
                await socket.send(
                    json.dumps({"type": "transcription.done", "text": "complete"})
                )
                return
            assert message["type"] == "input_audio_buffer.append"
            blocks.append(b64decode(message["audio"]))
            if len(blocks) == 1:
                await socket.send("ignored non-json")
                await socket.send(
                    json.dumps({"type": "transcription.delta", "delta": "com"})
                )

    async with serve(receive, "127.0.0.1", 0) as server:
        url = _address(server, "/v1/realtime")
        monkeypatch.setenv("AUDIO8_TARGET_DELAY_MS", "480.0")
        provider = Audio8Speech(realtime_url=url)
        streamed = [
            event
            async for event in provider.transcribe_stream(
                _split(pcm), {"language": "zh_CN"}
            )
        ]
        assert streamed == [
            {"type": "partial", "text": "com"},
            {"type": "final", "text": "complete"},
        ]
        buffered = await provider.transcribe(
            {"audio": encode_wav(pcm), "language": "en-US", "model": "fixture"}
        )
        assert buffered == {
            "language": "en",
            "text": "complete",
        }
        with pytest.raises(ValueError, match="Chinese"):
            await provider.transcribe({"audio": encode_wav(pcm), "language": "de"})
        with pytest.raises(ValueError, match="multiple"):
            await Audio8Speech(target_delay_ms=481).transcribe(
                {"audio": encode_wav(pcm)}
            )
        reference = await _original_socket_transcription(
            "audio8",
            {"realtimeUrl": url, "targetDelayMs": 480},
            {"language": "zh_CN"},
            {"language": "en-US", "model": "fixture"},
            pcm,
            run_original_provider,
        )
        if reference is not None:
            assert reference == {
                "streamed": streamed,
                "buffered": buffered,
                "settings": {
                    "language": to_audio8_language("EN-US", "zh"),
                    "defaultLanguage": to_audio8_language("", "zh"),
                    "delay": assert_target_delay(480),
                },
            }
            assert requests[:2] == requests[2:]
            del requests[2:]
    assert [header for header, _ in requests] == [
        {
            "type": "session.update",
            "model": "audio8-asr-infinite",
            "language": "zh",
            "target_delay_ms": 480,
        },
        {
            "type": "session.update",
            "model": "fixture",
            "language": "en",
            "target_delay_ms": 480,
        },
    ]
    for _, blocks in requests:
        assert [len(block) for block in blocks] == [3200, 3200, 600]
        assert b"".join(blocks) == pcm


@pytest.mark.asyncio
async def test_confucius4_binary_audio_reset_and_normal_close(
    monkeypatch, run_original_provider
):
    pcm = pack("<h", 103) * 3200
    requests = []
    monkeypatch.setenv("CONFUCIUS4_SECRET_KEY", "fixture-confucius-key")

    async def recognize(socket):
        header = json.loads(await socket.recv())
        UUID(header.pop("requestId"))
        first, last, eos = await socket.recv(), await socket.recv(), await socket.recv()
        assert eos == CONFUCIUS4_EOS
        requests.append((header, first, last))
        for message in (
            {"text": "a"},
            {"text": "b", "reset": True},
            {"reset": True},
            {"text": "c"},
        ):
            await socket.send(json.dumps({"status": "ok", "msg": message}))
        await socket.close(1000)

    async with serve(recognize, "127.0.0.1", 0) as server:
        url = _address(server)
        provider = Confucius4Speech(ws_url=url, smooth=True, use_vad=True)
        streamed = [event async for event in provider.transcribe_stream(_split(pcm))]
        assert streamed == [
            {"type": "delta", "text": "a"},
            {"type": "delta", "text": "b"},
            {"type": "final", "text": "ab"},
            {"type": "turn-end"},
            {"type": "turn-end"},
            {"type": "delta", "text": "c"},
            {"type": "final", "text": "c"},
        ]
        buffered = await provider.transcribe(
            {"audio": encode_wav(pcm), "language": "en", "prompt": "Fixture"}
        )
        assert buffered == {"text": "abc"}
        with pytest.raises(ValueError, match="UTF-16"):
            await provider.transcribe({"audio": encode_wav(pcm), "prompt": "🐱" * 2001})
        reference = await _original_socket_transcription(
            "confucius4",
            {
                "wsUrl": url,
                "secretKey": "fixture-confucius-key",
                "smooth": True,
                "useVad": True,
            },
            {},
            {"language": "en", "prompt": "Fixture"},
            pcm,
            run_original_provider,
        )
        if reference is not None:
            assert reference == {
                "streamed": streamed,
                "buffered": buffered,
                "settings": None,
            }
            if requests[:2] != requests[2:]:
                raise AssertionError(
                    "The original provider sent different fixture headers or PCM bytes"
                )
            del requests[2:]
    assert requests == [
        (
            {
                "channels": 1,
                "sample_rate": 16000,
                "language": "zhen",
                "use_vad": True,
                "secret_key": "fixture-confucius-key",
                "mode": "slow",
                "smooth": True,
            },
            pcm[:5120],
            pcm[5120:],
        ),
        (
            {
                "channels": 1,
                "sample_rate": 16000,
                "language": "en",
                "use_vad": True,
                "secret_key": "fixture-confucius-key",
                "mode": "slow",
                "smooth": True,
                "system_prompt": "Fixture",
            },
            pcm[:5120],
            pcm[5120:],
        ),
    ]


@pytest.mark.asyncio
async def test_confucius4_redacts_close_payload_and_requires_deployment_key(
    monkeypatch,
):
    monkeypatch.delenv("CONFUCIUS4_SECRET_KEY", raising=False)
    wav = encode_wav(b"\x01\x00")
    with pytest.raises(ValueError, match="CONFUCIUS4_SECRET_KEY"):
        await Confucius4Speech().transcribe({"audio": wav})
    with pytest.raises(ValueError, match="WSS"):
        await Confucius4Speech("fixture", ws_url="ws://example.test").transcribe(
            {"audio": wav}
        )

    async def reject(socket):
        await socket.recv()
        await socket.close(4401, "fixture secret echoed by server")

    async with serve(reject, "127.0.0.1", 0) as server:
        provider = Confucius4Speech("fixture", ws_url=_address(server))
        with pytest.raises(
            Confucius4SpeechError, match="rejected its secret key"
        ) as error:
            await provider.transcribe({"audio": wav})
    assert error.value.status == 4401
    assert "fixture" not in str(error.value)


@pytest.mark.asyncio
async def test_speech_timeout_starts_after_upload_and_abort_closes_socket():
    entered = asyncio.Event()
    disconnected = asyncio.Event()

    async def stall(socket):
        await socket.recv()
        entered.set()
        await socket.wait_closed()
        disconnected.set()

    async def pause_audio():
        yield b"\x00\x00"
        await asyncio.Future()

    async with serve(stall, "127.0.0.1", 0) as server:
        provider = Audio8Speech(realtime_url=_address(server), final_timeout_ms=10)
        assert [
            event async for event in provider.transcribe_stream(one_audio_chunk(b""))
        ] == [
            {"type": "error", "message": "Speech server timed out after end of audio"}
        ]
        await asyncio.wait_for(disconnected.wait(), timeout=1)
        entered.clear()
        disconnected.clear()
        signal = asyncio.Event()

        async def consume():
            return [
                event
                async for event in provider.transcribe_stream(
                    pause_audio(), {"signal": signal}
                )
            ]

        transcript = asyncio.create_task(consume())
        await asyncio.wait_for(entered.wait(), timeout=1)
        await asyncio.sleep(0.04)
        assert not transcript.done()
        signal.set()
        assert await asyncio.wait_for(transcript, timeout=1) == []
        await asyncio.wait_for(disconnected.wait(), timeout=1)


@pytest.mark.asyncio
@pytest.mark.parametrize("service", ["audio8", "confucius4"])
async def test_configured_gpu_speech_service(service):
    endpoint = os.getenv(
        "AUDIO8_REALTIME_URL" if service == "audio8" else "CONFUCIUS4_WS_URL"
    )
    if (
        not endpoint
        or service == "confucius4"
        and not os.getenv("CONFUCIUS4_SECRET_KEY")
    ):
        pytest.skip(f"No configured {service} service in this environment")
    provider = (
        Audio8Speech(realtime_url=endpoint)
        if service == "audio8"
        else Confucius4Speech(ws_url=endpoint)
    )
    result = await provider.transcribe({"audio": encode_wav(b"\x00\x00" * 16_000)})
    assert isinstance(result["text"], str)


_NEMO_WORDS = [
    {"word": " hello", "start": 0.0, "end": 0.6, "speaker": 0},
    {"word": " again", "start": 0.6, "end": 1.0, "speaker": "Speaker-00"},
    {"word": " bye ", "start": 1.2, "end": 1.4, "speaker": "2"},
]


@pytest.fixture
def nemo_http_server():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            form = BytesParser(policy=policy.default).parsebytes(
                b"MIME-Version: 1.0\r\nContent-Type: "
                + self.headers["Content-Type"].encode()
                + b"\r\n\r\n"
                + raw,
            )
            fields = {}
            for part in form.iter_parts():
                key = part.get_param("name", header="content-disposition")
                value = part.get_payload(decode=True)
                fields[key] = (
                    (part.get_filename(), part.get_content_type(), decode_wav(value))
                    if key == "file"
                    else value.decode()
                )
            requests.append((self.path, self.headers.get("Authorization"), fields))
            if self.path.endswith("diarizations"):
                output = {
                    "segments": [
                        {"start": 1.2, "end": 1.4},
                        {"start": 0.0, "end": 1.0, "speaker": 0},
                    ]
                }
            else:
                output = {"text": "hello again bye", "words": _NEMO_WORDS}
            code, content_type = 200, "application/json"
            if fields.get("model") == "broken":
                output = {
                    "error": {
                        "type": "invalid_request_error",
                        "message": "provider echoed an authentication value",
                    }
                }
                code = 422
            if fields.get("response_format") == "srt":
                content_type, data = (
                    "text/plain",
                    b"1\n00:00:00,000 --> 00:00:01,400\nhello again bye\n",
                )
            else:
                data = json.dumps(output).encode()
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


@pytest.mark.asyncio
async def test_nemo_batch_transcription_and_diarization(
    nemo_http_server,
    monkeypatch,
    run_original_provider,
):
    url, requests = nemo_http_server
    monkeypatch.setenv("NEMO_SPEECH_URL", url + "/v1/")
    monkeypatch.setenv("NEMO_SPEECH_API_KEY", "fixture-nemo-key")
    provider = NemoSpeech(default_model="fixture-model")
    wav = encode_wav(pack("<h", 42) * 48, 48_000)
    transcript = await provider.transcribe(
        {"audio": wav, "diarize": True, "language": "en", "maxSpeakers": 2}
    )
    assert transcript == {
        "text": "hello again bye",
        "words": [
            {**raw, "speaker": label}
            for raw, label in zip(
                _NEMO_WORDS, ("speaker_0", "speaker_0", "speaker_2"), strict=True
            )
        ],
        "segments": [
            {
                "id": 0,
                "start": 0.0,
                "end": 1.0,
                "speaker": "speaker_0",
                "text": "hello again",
            },
            {"id": 1, "start": 1.2, "end": 1.4, "speaker": "speaker_2", "text": "bye"},
        ],
    }
    assert requests[0] == (
        "/v1/audio/transcriptions",
        "Bearer fixture-nemo-key",
        {
            "file": ("audio.wav", "audio/wav", (16_000, [42] * 16)),
            "model": "fixture-model",
            "response_format": "verbose_json",
            "language": "en",
            "diarization": "true",
        },
    )
    speakers = await provider.diarize({"audio": wav})
    assert speakers == {
        "segments": [
            {"start": 0.0, "end": 1.0, "speaker": "speaker_0"},
            {"start": 1.2, "end": 1.4, "speaker": "speaker_unknown"},
        ]
    }
    assert requests[1][0] == "/v1/audio/diarizations"
    subtitles = await provider.transcribe({"audio": wav, "responseFormat": "srt"})
    assert subtitles["text"].startswith("1\n00:00")
    with pytest.raises(ValueError, match="verbose_json"):
        await provider.transcribe(
            {"audio": wav, "diarize": True, "responseFormat": "json"}
        )
    with pytest.raises(ValueError, match="1 to 8"):
        await provider.diarize({"audio": wav, "maxSpeakers": 9})
    with pytest.raises(NemoSpeechError, match="HTTP 422") as response:
        await provider.transcribe({"audio": wav, "model": "broken"})
    assert (
        response.value.status == 422 and response.value.code == "invalid_request_error"
    )
    if fixture := os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"):
        reference = await run_original_provider(
            "bonds/ai-speech/nemo-speech",
            """
            const subject = provider.createProvider({
              baseUrl: data.url, apiKey: 'fixture-nemo-key', defaultModel: 'fixture-model',
            });
            const audio = Buffer.from(data.wav, 'base64');
            const result = {
              transcript: await subject.transcribe({audio, diarize: true, language: 'en', maxSpeakers: 2}),
              speakers: await subject.diarize({audio}),
              subtitles: await subject.transcribe({audio, responseFormat: 'srt'}),
            };
            try { await subject.transcribe({audio, model: 'broken'}); }
            catch (error) { result.failure = [error.status, error.code]; }
            process.stdout.write(JSON.stringify(result));
            """,
            {"url": url + "/v1/", "wav": b64encode(wav).decode()},
            fixtures=(fixture,),
        )
        assert reference == {
            "transcript": transcript,
            "speakers": speakers,
            "subtitles": subtitles,
            "failure": [response.value.status, response.value.code],
        }
        if requests[:4] != requests[4:]:
            raise AssertionError(
                "The original NeMo provider sent different fixture audio or fields"
            )


@pytest.mark.asyncio
async def test_nemo_realtime_readiness_headers_and_final_words(run_original_provider):
    block = pack("<h", 20) * 1500
    prefix = "conversation.item.input_audio_transcription"

    async def recognize(socket):
        assert socket.request.path == "/v1/audio/transcriptions/realtime"
        assert socket.request.headers["Authorization"] == "Bearer fixture-nemo-key"
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(socket.recv(), timeout=0.025)
        await socket.send('{"type":"session.created"}')
        assert json.loads(await socket.recv()) == {
            "type": "session.update",
            "vad": False,
        }
        assert await socket.recv() == block
        await socket.send(json.dumps({"type": prefix + ".delta", "delta": "hello"}))
        assert json.loads(await socket.recv()) == {"type": "input_audio_buffer.commit"}
        await socket.send(
            json.dumps(
                {
                    "type": prefix + ".completed",
                    "transcript": "hello again bye",
                    "words": _NEMO_WORDS,
                }
            )
        )

    async with serve(recognize, "127.0.0.1", 0) as server:
        url = _address(server, "").replace("ws://", "http://")
        provider = NemoSpeech(
            "fixture-nemo-key", base_url=url, session_update={"vad": False}
        )
        events = [event async for event in provider.transcribe_stream(_split(block))]
        if fixture := os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"):
            original = await run_original_provider(
                "bonds/ai-speech/nemo-speech",
                """
                const subject = provider.createProvider({
                  baseUrl: data.url, apiKey: 'fixture-nemo-key', sessionUpdate: {vad: false},
                });
                const block = Buffer.from(data.block, 'base64');
                async function* chunks() {
                  for (let start = 0; start < block.length; start += 1199)
                    yield block.subarray(start, start + 1199);
                }
                const captured = [];
                for await (const event of subject.transcribeStream(chunks())) captured.push(event);
                process.stdout.write(JSON.stringify(captured));
                """,
                {"url": url, "block": b64encode(block).decode()},
                fixtures=(fixture,),
            )
            assert original == events
    assert events[0] == {"type": "partial", "text": "hello"}
    assert (
        events[1]["text"] == "hello again bye"
        and events[1]["words"][0]["speaker"] == "speaker_0"
    )

    async def stall(socket):
        await socket.wait_closed()

    async with serve(stall, "127.0.0.1", 0) as server:
        provider = NemoSpeech(
            base_url=_address(server, "").replace("ws://", "http://"),
            final_timeout_ms=10,
        )
        assert [event async for event in provider.transcribe_stream(_split(block))] == [
            {
                "type": "error",
                "message": "NeMo-Speech did not create a realtime session",
            },
        ]


@pytest.mark.asyncio
async def test_configured_nemo_service():
    if not os.getenv("NEMO_SPEECH_URL"):
        pytest.skip("No configured NeMo-Speech service in this environment")
    wav = encode_wav(b"\x00\x00" * 16_000)
    provider = NemoSpeech()
    assert isinstance((await provider.transcribe({"audio": wav}))["text"], str)
