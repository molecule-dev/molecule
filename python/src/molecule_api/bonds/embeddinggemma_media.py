"""Image patching and WAV features for the EmbeddingGemma 2 ONNX encoders."""

from io import BytesIO
from math import floor, sqrt
from struct import unpack_from
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image


def _resize_for_patches(
    width: int, height: int, patch: int, pooling: int, count: int
) -> tuple[int, int]:
    factor = sqrt(count * patch**2 / (width * height))
    alignment = pooling * patch
    new_width, new_height = (
        floor(factor * side / alignment) * alignment for side in (width, height)
    )
    longest = count // pooling**2 * alignment
    if new_height == 0:
        return min(width // height * alignment, longest), alignment
    if new_width == 0:
        return alignment, min(height // width * alignment, longest)
    return new_width, new_height


def _resize_image(
    image: Image.Image, width: int, height: int, resample: int
) -> NDArray[np.uint8]:
    import pyvips

    methods = {
        Image.Resampling.NEAREST: "nearest",
        Image.Resampling.BOX: "bilinear",
        Image.Resampling.BILINEAR: "bilinear",
        Image.Resampling.HAMMING: "bilinear",
        Image.Resampling.BICUBIC: "bicubic",
    }
    if resample not in methods and resample != Image.Resampling.LANCZOS:
        raise ValueError("Unsupported EmbeddingGemma image resampling mode")
    try:
        source = pyvips.Image.new_from_memory(
            image.tobytes(), image.width, image.height, len(image.getbands()), "uchar"
        )
        horizontal, vertical = width / image.width, height / image.height
        if resample == Image.Resampling.LANCZOS:
            return source.resize(horizontal, vscale=vertical, kernel="lanczos3").numpy()
        # Transformers.js uses Sharp's affine transform with a black background.
        return source.affine(
            [horizontal, 0, 0, vertical],
            interpolate=pyvips.Interpolate.new(methods[resample]),
            oarea=[0, 0, width, height],
            extend="background",
            background=[0],
        ).numpy()
    except pyvips.Error as error:
        raise ValueError("EmbeddingGemma could not resize the image") from error


def image_features(data: bytes, config: dict[str, Any]) -> dict[str, NDArray]:
    patch, pooling = config.get("patch_size", 16), config.get("pooling_kernel_size", 3)
    max_patches = config.get("max_soft_tokens", 280) * pooling**2
    with Image.open(BytesIO(data)) as source:
        image = source.convert("RGB") if config.get("do_convert_rgb", True) else source
        resized = None
        if config.get("do_resize", True):
            width, height = _resize_for_patches(
                image.width, image.height, patch, pooling, max_patches
            )
            if image.size != (width, height):
                resized = _resize_image(
                    image,
                    width,
                    height,
                    config.get("resample", 3),
                )
        pixels = np.array(image if resized is None else resized, dtype=np.float64)
    if config.get("do_rescale", True):
        pixels *= config.get("rescale_factor", 1 / 255)
    if pixels.ndim == 2:
        pixels = pixels[:, :, None]
    pixels = pixels.astype(np.float32)
    height, width, channels = pixels.shape
    rows, cols = height // patch, width // patch
    cropped = pixels[: rows * patch, : cols * patch]
    tiles = cropped.reshape(rows, patch, cols, patch, channels).transpose(0, 2, 1, 3, 4)
    count = rows * cols
    features = np.zeros((1, max_patches, patch * patch * channels), dtype=np.float32)
    features[0, :count] = tiles.reshape(count, patch * patch * channels)
    positions = np.full((1, max_patches, 2), -1, dtype=np.int64)
    positions[0, :count, 0] = np.tile(np.arange(cols), rows)
    positions[0, :count, 1] = np.repeat(np.arange(rows), cols)
    return {"pixel_values": features, "pixel_position_ids": positions}


def decode_wav(data: bytes) -> tuple[NDArray[np.float32], int]:
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError("EmbeddingGemma audio must be a RIFF/WAVE file")
    body = view = memoryview(data)
    format_code = channels = rate = bits = 0
    offset = 12
    while offset + 8 <= len(view):
        tag, size = unpack_from("<4sI", view, offset)
        start = offset + 8
        end = min(start + size, len(view))
        if tag == b"fmt " and end - start >= 16:
            format_code, channels, rate, _, _, bits = unpack_from(
                "<HHIIHH", view, start
            )
            if format_code == 0xFFFE and end - start >= 26:
                format_code = unpack_from("<H", view, start + 24)[0]
        elif tag == b"data":
            body = view[start:end]
            break
        offset = start + size + size % 2
    if (
        body is view
        or channels < 1
        or rate < 1
        or (format_code, bits)
        not in {(1, 8), (1, 16), (1, 24), (1, 32), (3, 32), (3, 64)}
    ):
        raise ValueError("EmbeddingGemma requires PCM or IEEE float WAV audio")
    sample_bytes = bits // 8
    frame_bytes = sample_bytes * channels
    body = body[: len(body) // frame_bytes * frame_bytes]
    if format_code == 3:
        samples = np.frombuffer(body, dtype="<f4" if bits == 32 else "<f8")
    elif bits == 8:
        samples = (np.frombuffer(body, dtype=np.uint8).astype(np.float64) - 128) / 128
    elif bits == 24:
        octets = np.frombuffer(body, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        integer = octets[:, 0] | octets[:, 1] << 8 | octets[:, 2] << 16
        samples = ((integer ^ 0x800000) - 0x800000) / 0x800000
    else:
        samples = np.frombuffer(body, dtype="<i2" if bits == 16 else "<i4").astype(
            np.float64
        ) / (1 << (bits - 1))
    mono = (
        samples.reshape(-1, channels).mean(axis=1, dtype=np.float64).astype(np.float32)
    )
    return mono, rate


def resample_audio(
    samples: NDArray[np.float32], rate: int, target: int
) -> NDArray[np.float32]:
    if rate == target or samples.size == 0:
        return samples
    positions = (rate / target) * np.arange(samples.size * target // rate)
    return np.interp(positions, np.arange(samples.size), samples).astype(np.float32)


def _mel_filters(
    size: int, bins: int, low: float, high: float, rate: int
) -> NDArray[np.float32]:
    mel = np.linspace(
        2595 * np.log10(1 + low / 700), 2595 * np.log10(1 + high / 700), size + 2
    )
    edges = 700 * (np.power(10, mel / 2595) - 1)
    frequencies = np.linspace(0, rate // 2, bins)
    intervals = np.diff(edges)
    rise = (frequencies[None, :] - edges[:-2, None]) / intervals[:-1, None]
    fall = (edges[2:, None] - frequencies[None, :]) / intervals[1:, None]
    return np.maximum(0, np.minimum(rise, fall)).astype(np.float32)


def audio_features(data: bytes, config: dict[str, Any]) -> dict[str, NDArray]:
    decoded, original_rate = decode_wav(data)
    sample_rate = config.get("sampling_rate", 16_000)
    samples = resample_audio(decoded, original_rate, sample_rate)[:480_000]
    frame, hop = config.get("frame_length", 320), config.get("hop_length", 160)
    fft = config.get("fft_length", 512)
    left, right = frame // 2, -samples.size % 128
    padded = np.pad(
        samples.astype(np.float64),
        (left, right),
        constant_values=(0, config.get("padding_value", 0)),
    )
    if padded.size <= frame:
        raise ValueError("The WAV clip is too short for an EmbeddingGemma audio frame")
    windows = np.lib.stride_tricks.sliding_window_view(padded, frame + 1)[
        ::hop, :-1
    ].copy()
    preemphasis = config.get("preemphasis", 0)
    if preemphasis:
        windows[:, 1:] -= preemphasis * windows[:, :-1]
        windows[:, 0] *= 1 - preemphasis
    windows *= np.hanning(frame + 1)[:-1]
    spectrum = np.abs(np.fft.rfft(windows, n=fft)).astype(np.float32)
    bands = _mel_filters(
        config.get("feature_size", 128),
        spectrum.shape[1],
        config.get("min_frequency", 0),
        config.get("max_frequency", sample_rate / 2),
        sample_rate,
    )
    features = np.log(spectrum @ bands.T + config.get("mel_floor", 0.001)).astype(
        np.float32
    )
    valid = np.arange(windows.shape[0]) * hop + frame < samples.size + left
    features[~valid] = 0
    return {
        "input_features": features[None, :, :],
        "input_features_mask": valid[None, :],
    }
