"""Local FFmpeg HLS streams, adaptive variants, and M3U8 playlists."""

import asyncio
import os
import re
import shutil
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from math import ceil, isfinite
from pathlib import Path
from tempfile import gettempdir
from time import time_ns
from typing import Literal, TypedDict
from uuid import uuid4

from molecule_api.js_values import js_string
from molecule_api.media_streaming import (
    MediaInput,
    StreamManifest,
    StreamOptions,
    StreamSegment,
    TranscodeProfile,
    TranscodeResult,
    TranscodeVariant,
)

_PATH_COMPONENT = re.compile(r"[A-Za-z0-9._-]+\Z")
_SEGMENT_FILE = re.compile(r"seg-\d{3,}\.ts\Z")
_VIDEO_CODEC = re.compile(r"[A-Za-z0-9_-]+\Z")


class M3U8PlaylistOptions(TypedDict, total=False):
    version: int
    targetDuration: float
    playlistType: Literal["vod", "event"]
    mediaSequence: int


@dataclass(frozen=True)
class HLSConfig:
    ffmpeg_path: str = "ffmpeg"
    ffprobe_path: str | None = None
    output_base_path: str | Path | None = None
    segment_duration: float = 6
    hls_version: int = 3
    timeout_seconds: float = 1800


def assert_safe_path_component(value: str, label: str) -> str:
    if (
        not isinstance(value, str)
        or value in (".", "..")
        or not _PATH_COMPONENT.fullmatch(value)
    ):
        raise ValueError(f"Invalid {label}. Expected a single path component.")
    return value


def assert_segment_index(index: int) -> int:
    if type(index) is not int or index < 0:
        raise ValueError("Segment index must be a non-negative integer.")
    return index


def resolve_within_base(base: str | Path, *parts: str) -> Path:
    root = Path(base).resolve()
    resolved = root.joinpath(*parts).resolve()
    if not resolved.is_relative_to(root):
        raise ValueError("The stream path escapes its output directory.")
    return resolved


def _decimal(value: float) -> str:
    return js_string(value)


def _playlist_value(uri: str) -> str:
    if not uri or uri.startswith("#") or "\r" in uri or "\n" in uri:
        raise ValueError("A playlist URI must be one non-empty line.")
    return uri


def generate_media_playlist(
    segments: Sequence[StreamSegment], options: M3U8PlaylistOptions | None = None
) -> str:
    options = options or {}
    target = options.get("targetDuration")
    if target is None:
        target = ceil(max(0, max((item["duration"] for item in segments), default=0)))
    lines = [
        "#EXTM3U",
        f"#EXT-X-VERSION:{options.get('version', 3)}",
        f"#EXT-X-TARGETDURATION:{_decimal(target)}",
        f"#EXT-X-MEDIA-SEQUENCE:{options.get('mediaSequence', 0)}",
        f"#EXT-X-PLAYLIST-TYPE:{options.get('playlistType', 'vod').upper()}",
    ]
    for item in segments:
        duration = Decimal(item["duration"] or 0).quantize(
            Decimal("0.000001"), rounding=ROUND_HALF_UP
        )
        lines.extend((f"#EXTINF:{duration:f},", _playlist_value(item["uri"])))
    lines.extend(("#EXT-X-ENDLIST", ""))
    return "\n".join(lines)


def generate_master_playlist(variants: Sequence[TranscodeVariant]) -> str:
    lines = ["#EXTM3U"]
    for variant in variants:
        profile = assert_safe_path_component(variant["profile"], "profile name")
        metadata = (
            f"#EXT-X-STREAM-INF:BANDWIDTH={variant['bitrate']},"
            f'RESOLUTION={variant["width"]}x{variant["height"]},NAME="{profile}"'
        )
        lines.extend(
            (
                metadata,
                _playlist_value(variant["uri"]),
            )
        )
    lines.append("")
    return "\n".join(lines)


class HLSStreaming:
    def __init__(self, config: HLSConfig | None = None) -> None:
        self.config = config or HLSConfig()
        self._base = Path(self.config.output_base_path or gettempdir()).resolve()
        self._segments: dict[str, tuple[bytes, ...]] = {}

    def _duration(self, options: StreamOptions | None = None) -> float:
        duration = (options or {}).get("segmentDuration", self.config.segment_duration)
        if not isfinite(duration) or duration <= 0:
            raise ValueError("Segment duration must be positive and finite.")
        return duration

    @asynccontextmanager
    async def _output(
        self, source: MediaInput, root: Path
    ) -> AsyncIterator[tuple[str, Path, Path]]:
        if isinstance(source, bytes):
            input_path = None
        else:
            input_path = Path(os.fspath(source))
            if "://" in os.fspath(source) or not input_path.is_absolute():
                raise ValueError(
                    "Media input must be a local absolute file path or bytes."
                )
            if not await asyncio.to_thread(input_path.is_file):
                raise ValueError("Media input must be a regular local file.")
        stream_id = f"hls-{time_ns() // 1_000_000}-{uuid4().hex}"
        output = resolve_within_base(root, stream_id)
        await asyncio.to_thread(output.mkdir, parents=True, mode=0o700)
        try:
            if input_path is None:
                assert isinstance(source, bytes)
                input_path = output / "input.tmp"
                await asyncio.to_thread(input_path.write_bytes, source)
            yield stream_id, output, input_path
            if input_path.parent == output and input_path.name == "input.tmp":
                await asyncio.to_thread(input_path.unlink)
        except BaseException:
            await asyncio.to_thread(shutil.rmtree, output, ignore_errors=True)
            raise

    async def _ffmpeg(
        self, source: Path, output: Path, duration: float, arguments: Sequence[str]
    ) -> None:
        process = await asyncio.create_subprocess_exec(
            self.config.ffmpeg_path,
            "-nostdin",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,crypto",
            "-i",
            str(source),
            *arguments,
            "-start_number",
            "0",
            "-hls_time",
            _decimal(duration),
            "-hls_list_size",
            "0",
            "-hls_segment_filename",
            str(output / "seg-%03d.ts"),
            "-f",
            "hls",
            str(output / "index.m3u8"),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(self.config.timeout_seconds):
                status = await process.wait()
        except BaseException:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()
            raise
        if status:
            raise RuntimeError(f"FFmpeg HLS encoding failed with exit code {status}.")

    async def create_stream(
        self, source: MediaInput, options: StreamOptions | None = None
    ) -> StreamManifest:
        duration = self._duration(options)
        output_path = (options or {}).get("outputPath")
        root = self._base if output_path is None else Path(output_path).resolve()
        async with self._output(source, root) as (stream_id, output, input_path):
            await self._ffmpeg(input_path, output, duration, ("-codec", "copy"))
            filenames = await asyncio.to_thread(os.listdir, output)
            filenames = sorted(
                name for name in filenames if _SEGMENT_FILE.fullmatch(name)
            )
            segments: list[StreamSegment] = [
                {"index": index, "duration": duration, "uri": f"/{stream_id}/{name}"}
                for index, name in enumerate(filenames)
            ]
            encoded = await asyncio.to_thread(
                lambda: tuple((output / name).read_bytes() for name in filenames)
            )
        self._segments[stream_id] = encoded
        return {
            "id": stream_id,
            "protocol": "hls",
            "manifestUri": f"/{stream_id}/index.m3u8",
            "duration": sum(segment["duration"] for segment in segments),
            "segments": segments,
        }

    async def transcode(
        self, source: MediaInput, profiles: Sequence[TranscodeProfile]
    ) -> TranscodeResult:
        duration = self._duration()
        for profile in profiles:
            assert_safe_path_component(profile["name"], "profile name")
            if not _VIDEO_CODEC.fullmatch(profile.get("codec", "h264")):
                raise ValueError("Invalid video codec.")
            if any(
                type(item) is not int
                for item in (
                    profile["width"],
                    profile["height"],
                    profile["videoBitrate"],
                    profile["audioBitrate"],
                )
            ):
                raise ValueError("Video dimensions and bitrates must be integers.")
        if len({profile["name"] for profile in profiles}) != len(profiles):
            raise ValueError("Transcode profile names must be unique.")
        async with self._output(source, self._base) as (stream_id, output, input_path):
            variants: list[TranscodeVariant] = []
            for profile in profiles:
                name = profile["name"]
                directory = resolve_within_base(output, name)
                await asyncio.to_thread(directory.mkdir)
                codec = profile.get("codec", "h264")
                await self._ffmpeg(
                    input_path,
                    directory,
                    duration,
                    (
                        "-c:v",
                        "libx264" if codec == "h264" else codec,
                        "-b:v",
                        str(profile["videoBitrate"]),
                        "-c:a",
                        "aac",
                        "-b:a",
                        str(profile["audioBitrate"]),
                        "-vf",
                        f"scale={profile['width']}:{profile['height']}",
                    ),
                )
                variants.append(
                    {
                        "profile": name,
                        "uri": f"/{stream_id}/{name}/index.m3u8",
                        "width": profile["width"],
                        "height": profile["height"],
                        "bitrate": profile["videoBitrate"],
                    }
                )
            await asyncio.to_thread(
                (output / "master.m3u8").write_text,
                generate_master_playlist(variants),
                encoding="utf-8",
            )
        return {
            "id": stream_id,
            "masterManifestUri": f"/{stream_id}/master.m3u8",
            "variants": variants,
        }

    def generate_manifest(
        self, segments: Sequence[StreamSegment], options: StreamOptions | None = None
    ) -> str:
        return generate_media_playlist(
            segments,
            {
                "version": self.config.hls_version,
                "targetDuration": self._duration(options),
            },
        )

    async def get_segment(self, stream_id: str, segment_index: int) -> bytes:
        assert_safe_path_component(stream_id, "stream id")
        index = assert_segment_index(segment_index)
        if (segments := self._segments.get(stream_id)) is not None and index < len(
            segments
        ):
            return segments[index]
        path = resolve_within_base(self._base, stream_id, f"seg-{index:03d}.ts")
        return await asyncio.to_thread(path.read_bytes)
