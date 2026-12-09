"""Whistle audio and stream contracts, with an optional original-engine oracle."""

import asyncio
import json
import os
import shutil
import subprocess
from array import array
from base64 import b64decode, b64encode
from contextlib import aclosing
from pathlib import Path
from struct import pack

import pytest

from molecule_api.bonds.speech_pcm import encode_wav, wav_to_target_pcm
from molecule_api.bonds.whistle_audio import (
    WhistleStreamAudio,
    WhistleWavError,
    decode_whistle_wav,
)
from molecule_api.bonds.whistle_speech import WhistleSpeech

_SOURCE = (
    Path(__file__).resolve().parents[2] / "packages/api/bonds/ai-speech/whistle/src"
)


def _run_node(program, *args):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is required for the original Whistle implementation")
    result = subprocess.run(
        [
            node,
            "--experimental-transform-types",
            "--input-type=module",
            "-e",
            program,
            *args,
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return json.loads(result.stdout)


def _input_wav(fmt, depth, rate, channels, pcm):
    width = channels * (depth // 8)
    fmt_bytes = pack("<HHIIHH", fmt, channels, rate, rate * width, width, depth)
    wav = b"WAVEfmt " + pack("<I", len(fmt_bytes)) + fmt_bytes
    wav += b"data" + pack("<I", len(pcm)) + pcm
    return b"RIFF" + pack("<I", len(wav)) + wav


def test_whistle_wav_formats_and_stream_blocks_match_original(tmp_path):
    shutil.copyfile(_SOURCE / "engine.ts", tmp_path / "engine.ts")
    source = (_SOURCE / "wav.ts").read_text().replace("'./engine.js'", "'./engine.ts'")
    (tmp_path / "wav.ts").write_text(source)
    clips = []
    for depth in (8, 16, 24, 32):
        width = depth // 8
        if depth == 8:
            pcm = bytes(range(204))
        else:
            pcm = b"".join(
                (n * 229 - 15_000).to_bytes(width, "little", signed=True)
                for n in range(204)
            )
        clips.append(_input_wav(1, depth, 11_025, 2, pcm))
    clips.append(
        _input_wav(
            3, 32, 22_050, 2, b"".join(pack("<f", n / 100 - 1) for n in range(204))
        )
    )
    raw = b"".join(pack("<h", n * 229 % 65_536 - 32_768) for n in range(777))
    original = _run_node(
        """
const {decodeWavToMono16k, FloatBlockResampler} = await import(process.argv[1]);
const toBytes = (data) => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
const clips = JSON.parse(process.argv[2]).map((wav) => toBytes(decodeWavToMono16k(Buffer.from(wav, 'base64')).samples));
const pcm = Buffer.from(process.argv[3], 'base64');
const stream = new FloatBlockResampler(22050, 16000, 100);
const blocks = [];
for (let offset = 0; offset < pcm.length; offset += 26) {
    const chunk = pcm.subarray(offset, offset + 26);
    const samples = Float32Array.from({length: chunk.length / 2}, (_, i) => chunk.readInt16LE(i * 2) / 32768);
    blocks.push(...stream.push(samples).map(toBytes));
}
const tail = stream.flush();
console.log(JSON.stringify({clips, blocks, tail: tail && toBytes(tail)}));
""",
        (tmp_path / "wav.ts").as_uri(),
        json.dumps([b64encode(clip).decode() for clip in clips]),
        b64encode(raw).decode(),
    )
    assert [decode_whistle_wav(clip).tobytes() for clip in clips] == [
        b64decode(clip) for clip in original["clips"]
    ]
    converter = WhistleStreamAudio(22_050, block_size=100)
    blocks = [
        block.tobytes()
        for offset in range(0, len(raw), 13)
        for block in converter.push(raw[offset : offset + 13])
    ]
    assert blocks == [b64decode(block) for block in original["blocks"]]
    assert converter.finish().tobytes() == b64decode(original["tail"])

    with pytest.raises(WhistleWavError) as unsupported:
        decode_whistle_wav(_input_wav(1, 16, 1, 1, b"\x00\x00"))
    assert unsupported.value.code == "unsupported-format"
    with pytest.raises(WhistleWavError) as truncated:
        decode_whistle_wav(b"RIFF\x00\x00\x00\x00WAVEjunk\xf8\xff\xff\xff")
    assert truncated.value.code == "truncated"


class _Model:
    def __init__(self):
        self.batch = []
        self.streams = 0
        self.finished = 0

    def transcribe(self, pcm, language, keywords, word_timestamps):
        self.batch.append((len(pcm), language, keywords, word_timestamps))
        return {
            "text": " fixture ",
            "language": language,
            "words": [{"word": "fixture", "start": 0.1, "end": 0.2}],
        }

    def stream(self, chunks, language, keywords):
        self.streams += 1
        try:
            for n, chunk in enumerate(chunks):
                assert isinstance(chunk, array)
                yield {"text": f"block-{n}", "pending": "tentative"}
        finally:
            self.finished += 1
        yield {"text": "settled", "pending": ""}


@pytest.mark.asyncio
async def test_whistle_batch_windows_word_timestamps_and_language():
    model = _Model()
    provider = WhistleSpeech(default_keywords=["first", "next"])
    provider._model = model
    audio = encode_wav(b"\x00\x00" * 16_000 * 31)
    result = await provider.transcribe(
        {"audio": audio, "language": "en-US", "timestampGranularity": "both"}
    )
    assert model.batch == [
        (480_000, "en", "first\nnext", True),
        (16_000, "en", "first\nnext", True),
    ]
    assert result == {
        "text": "fixture fixture",
        "duration": 31,
        "language": "en",
        "segments": [
            {"id": 0, "start": 0, "end": 30, "text": "fixture"},
            {"id": 1, "start": 30, "end": 31, "text": "fixture"},
        ],
        "words": [
            {"word": "fixture", "start": 0.1, "end": 0.2},
            {"word": "fixture", "start": 30.1, "end": 30.2},
        ],
    }
    with pytest.raises(ValueError, match="Whistle transcribes"):
        await provider.transcribe({"audio": audio, "language": "ja"})


async def _chunks(pcm):
    for start in range(0, len(pcm), 2981):
        yield pcm[start : start + 2981]


@pytest.mark.asyncio
async def test_whistle_stream_commits_and_releases_gate_on_early_close():
    model = _Model()
    provider = WhistleSpeech()
    provider._model = model
    speech = b"\x00\x00" * 16_010

    async def events():
        return [event async for event in provider.transcribe_stream(_chunks(speech))]

    async with aclosing(provider.transcribe_stream(_chunks(speech))) as first:
        assert await anext(first) == {"type": "delta", "text": "block-0"}
        second = asyncio.create_task(events())
        await asyncio.sleep(0)
        assert model.streams == 1
    assert await asyncio.wait_for(second, timeout=2) == [
        {"type": "delta", "text": "block-0"},
        {"type": "partial", "text": "tentative"},
        {"type": "delta", "text": "block-1"},
        {"type": "delta", "text": "settled"},
        {"type": "final", "text": "block-0 block-1 settled"},
    ]
    assert model.streams == model.finished == 2


@pytest.mark.asyncio
async def test_live_whistle_native_matches_original_cpu_model():
    root = os.getenv("MOLECULE_TEST_WHISTLE_ASSETS")
    if not root:
        pytest.skip("Original Whistle weights, WASM files and WAV sample are needed")
    assets = Path(root)
    audio = (assets / "jfk.wav").read_bytes()
    waveform = wav_to_target_pcm(audio)
    provider = WhistleSpeech(weights_path=assets / "whistle.cact")
    result = await provider.transcribe(
        {"audio": audio, "language": "en", "timestampGranularity": "word"}
    )
    original = await asyncio.to_thread(
        _run_node,
        """
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const {loadWhistleEngine} = await import(process.argv[1]);
const root = process.argv[2];
const engine = await loadWhistleEngine({
    enginePath: join(root, 'needle.js'), wasmPath: join(root, 'needle.wasm'), weightsPath: join(root, 'whistle.cact'),
    jsUrl: '', wasmUrl: '', weightsUrl: '',
});
const wav = readFileSync(join(root, 'jfk.wav'));
let pos = 12;
while (wav.subarray(pos, pos + 4).toString() !== 'data') pos += 8 + wav.readUInt32LE(pos + 4);
const pcm = Float32Array.from({length: wav.readUInt32LE(pos + 4) / 2}, (_, i) => wav.readInt16LE(pos + 8 + 2 * i) / 32768);
const batch = engine.transcribe(pcm, {language: 'en', wordTimestamps: true});
const pieces = [];
for (let from = 0; from < pcm.length; from += 16000) {
  const pass = engine.streamProcess(pcm.subarray(from, from + 16000), {language: 'en'});
  if (pass.text.trim()) pieces.push(pass.text.trim());
}
const tail = engine.streamStop().text.trim();
if (tail) pieces.push(tail);
console.log(JSON.stringify({batch, stream: pieces.join(' ')}));
""",
        (_SOURCE / "engine.ts").as_uri(),
        assets.as_posix(),
    )
    assert result["text"] == original["batch"]["text"]
    assert result["language"] == original["batch"]["language"] == "en"
    assert len(result["words"]) == len(original["batch"]["words"]) > 10
    for actual, expected in zip(
        result["words"], original["batch"]["words"], strict=True
    ):
        assert actual["word"] == expected["word"]
        # Preserve the 80 ms boundary when subtracting binary floating point timestamps.
        assert actual["start"] == pytest.approx(expected["start"], abs=0.08 + 1e-9)
        assert actual["end"] == pytest.approx(expected["end"], abs=0.08 + 1e-9)
    events = [
        event
        async for event in provider.transcribe_stream(
            _chunks(waveform), {"language": "en"}
        )
    ]
    assert events[-1] == {"type": "final", "text": original["stream"]}
