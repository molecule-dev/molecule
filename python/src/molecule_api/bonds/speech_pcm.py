"""PCM16 WAV conversion and streaming resampling for self-hosted speech."""

import wave
from array import array
from collections.abc import AsyncIterable, AsyncIterator, Sequence
from io import BytesIO
from math import floor, isfinite
from struct import iter_unpack
from sys import byteorder

TARGET_SAMPLE_RATE = 16_000


def _samples(data: bytes) -> list[int]:
    return [value for (value,) in iter_unpack("<h", data[: len(data) // 2 * 2])]


def _pcm(samples: Sequence[int]) -> bytes:
    values = array("h", samples)
    if byteorder != "little":
        values.byteswap()
    return values.tobytes()


def decode_wav(data: bytes) -> tuple[int, list[int]]:
    """Decode 16-bit WAV to mono with the original provider's rounding."""
    try:
        with wave.open(BytesIO(data), "rb") as audio:
            if audio.getsampwidth() != 2 or audio.getcomptype() != "NONE":
                raise ValueError("Speech transcription requires 16-bit PCM WAV audio")
            rate, channels = audio.getframerate(), audio.getnchannels()
            samples = _samples(audio.readframes(audio.getnframes()))
    except (EOFError, wave.Error):
        raise ValueError("Speech transcription requires 16-bit PCM WAV audio") from None
    if channels == 1:
        return rate, samples
    return rate, [
        floor(sum(samples[start : start + channels]) / channels + 0.5)
        for start in range(0, len(samples) - channels + 1, channels)
    ]


def encode_wav(pcm: bytes, sample_rate: int = TARGET_SAMPLE_RATE) -> bytes:
    output = BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        audio.writeframes(pcm)
    return output.getvalue()


class Pcm16Resampler:
    """Keep interpolation state and an incomplete sample between input chunks."""

    def __init__(self, from_rate: int, to_rate: int = TARGET_SAMPLE_RATE) -> None:
        if not all(isfinite(rate) and rate > 0 for rate in (from_rate, to_rate)):
            raise ValueError("Speech sample rates must be positive")
        self._same = from_rate == to_rate
        self._step = from_rate / to_rate
        self._tail: list[int] = []
        self._position = 0.0
        self._carry = b""

    def push_samples(self, samples: list[int]) -> list[int]:
        if self._same:
            return samples
        buffer = self._tail + samples
        output = []
        while (index := floor(self._position)) + 1 < len(buffer):
            fraction = self._position - index
            output.append(
                floor(
                    buffer[index] * (1 - fraction) + buffer[index + 1] * fraction + 0.5
                )
            )
            self._position += self._step
        drop = min(floor(self._position), max(len(buffer) - 1, 0))
        self._tail = buffer[drop:]
        self._position -= drop
        return output

    def flush_samples(self) -> list[int]:
        output = []
        while self._position <= len(self._tail) - 1:
            output.append(self._tail[floor(self._position)])
            self._position += self._step
        self._tail, self._position, self._carry = [], 0.0, b""
        return output

    def push(self, data: bytes) -> bytes:
        data = self._carry + data
        complete = len(data) // 2 * 2
        self._carry = data[complete:]
        return _pcm(self.push_samples(_samples(data[:complete])))

    def flush(self) -> bytes:
        return _pcm(self.flush_samples())


def wav_to_target_pcm(data: bytes) -> bytes:
    rate, samples = decode_wav(data)
    resampler = Pcm16Resampler(rate)
    return _pcm(resampler.push_samples(samples) + resampler.flush_samples())


def target_wav(data: bytes) -> bytes:
    return encode_wav(wav_to_target_pcm(data))


async def target_blocks(
    audio: AsyncIterable[bytes],
    sample_rate: int,
    block_bytes: int,
) -> AsyncIterator[bytes]:
    if block_bytes <= 0 or block_bytes % 2:
        raise ValueError("PCM block size must be a positive even integer")
    resampler = Pcm16Resampler(sample_rate)
    pending = bytearray()
    async for chunk in audio:
        pending.extend(
            chunk if sample_rate == TARGET_SAMPLE_RATE else resampler.push(chunk)
        )
        sent = len(pending) // block_bytes * block_bytes
        for offset in range(0, sent, block_bytes):
            yield bytes(pending[offset : offset + block_bytes])
        del pending[:sent]
    pending.extend(resampler.flush())
    usable = len(pending) // 2 * 2
    if usable:
        yield bytes(pending[:usable])


async def one_audio_chunk(audio: bytes) -> AsyncIterator[bytes]:
    yield audio
