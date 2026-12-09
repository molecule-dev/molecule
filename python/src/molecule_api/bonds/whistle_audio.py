"""WAV and streaming float PCM conversion for Whistle's 16 kHz model."""

from array import array
from collections.abc import Iterator, Sequence
from math import floor, isfinite
from struct import iter_unpack, unpack_from

from molecule_api.bonds.speech_pcm import TARGET_SAMPLE_RATE


class WhistleWavError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _interpolate(source: Sequence[float], position: float) -> float:
    index = floor(position)
    first = source[index]
    second = source[index + 1] if index + 1 < len(source) else first
    return first + (second - first) * (position - index)


def decode_whistle_wav(audio: bytes) -> array[float]:
    """Read uncompressed integer and float WAV and resample the mixed channels."""
    if len(audio) < 12 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        raise WhistleWavError("not-wav", "Audio is not a RIFF/WAVE file")
    fmt, channels, rate, depth = 0, 0, 0, 0
    data = memoryview(b"")
    view = memoryview(audio)
    offset = 12
    while offset + 8 <= len(audio):
        kind, size = unpack_from("<4sI", view, offset)
        body = offset + 8
        if kind == b"fmt ":
            if size < 16 or body + 16 > len(audio):
                raise WhistleWavError("truncated", "WAV fmt chunk is truncated")
            fmt, channels, rate, _, _, depth = unpack_from("<HHIIHH", view, body)
        elif kind == b"data":
            data = view[body : body + size]
        offset = body + size + size % 2
    if not (fmt and channels and rate and data):
        raise WhistleWavError("truncated", "WAV is missing format or audio data")
    if fmt not in {1, 3} or fmt == 3 and depth != 32 or depth not in {8, 16, 24, 32}:
        raise WhistleWavError(
            "unsupported-format", "Whistle requires uncompressed PCM WAV"
        )
    if not 4000 <= rate <= 384_000:
        raise WhistleWavError(
            "unsupported-format", "Whistle WAV sample rate must be 4000–384000 Hz"
        )

    width = depth // 8
    frame_width = width * channels
    usable = len(data) // frame_width * frame_width
    if fmt == 3:
        samples = (value for (value,) in iter_unpack("<f", data[:usable]))
    elif depth == 8:
        samples = ((value - 128) / 128 for value in data[:usable])
    else:
        scale = 1 << (depth - 1)
        samples = (
            int.from_bytes(data[index : index + width], "little", signed=True) / scale
            for index in range(0, usable, width)
        )
    mono = array(
        "f",
        (
            sum(next(samples) for _ in range(channels)) / channels
            for _ in range(usable // frame_width)
        ),
    )
    if rate == TARGET_SAMPLE_RATE:
        return mono
    ratio = rate / TARGET_SAMPLE_RATE
    return array(
        "f",
        (
            _interpolate(mono, index * ratio)
            for index in range(floor(len(mono) / ratio))
        ),
    )


class WhistleStreamAudio:
    """Keep an odd byte and the interpolation window between PCM16 chunks."""

    def __init__(self, rate: int, block_size: int = TARGET_SAMPLE_RATE) -> None:
        if not isfinite(rate) or rate < 1:
            raise ValueError("Whistle streaming requires a positive sample rate")
        self._ratio = rate / TARGET_SAMPLE_RATE
        self._block_size = block_size
        self._raw = array("f")
        self._carry = b""
        self._start = 0
        self._produced = 0

    def push(self, chunk: bytes) -> Iterator[array[float]]:
        data = self._carry + chunk
        usable = len(data) // 2 * 2
        self._carry = data[usable:]
        self._raw.extend(value / 32768 for (value,) in iter_unpack("<h", data[:usable]))
        block_size = self._block_size
        if self._ratio == 1:
            for start in range(
                0, len(self._raw) // block_size * block_size, block_size
            ):
                yield self._raw[start : start + block_size]
            self._raw = self._raw[len(self._raw) // block_size * block_size :]
            return
        while floor(
            (self._produced + block_size - 1) * self._ratio
        ) + 1 < self._start + len(self._raw):
            yield self._emit(block_size)

    def _emit(self, count: int) -> array[float]:
        block = array(
            "f",
            (
                _interpolate(
                    self._raw, (self._produced + index) * self._ratio - self._start
                )
                for index in range(count)
            ),
        )
        self._produced += count
        keep = min(floor(self._produced * self._ratio) - self._start, len(self._raw))
        self._raw = self._raw[keep:]
        self._start += keep
        return block

    def finish(self) -> array[float]:
        if self._ratio == 1:
            return self._raw
        count = (
            floor((self._start + len(self._raw) - 1) / self._ratio) - self._produced + 1
        )
        return self._emit(count) if count > 0 and self._raw else array("f")
