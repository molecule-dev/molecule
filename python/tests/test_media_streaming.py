"""Exercise playlists and local HLS encoding with the actual FFmpeg executable."""

import shutil
import subprocess

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.hls_streaming import (
    HLSConfig,
    HLSStreaming,
    generate_media_playlist,
)
from molecule_api.media_streaming import MediaStreaming


def test_playlist_m3u8_format_and_dispatch():
    segments = [
        {"index": 0, "duration": 1.25, "uri": "s0.ts"},
        {"index": 1, "duration": 0.0078125, "uri": "s1.ts"},
    ]
    assert generate_media_playlist(
        segments, {"mediaSequence": 2, "playlistType": "event"}
    ) == (
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n"
        "#EXT-X-MEDIA-SEQUENCE:2\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
        "#EXTINF:1.250000,\ns0.ts\n#EXTINF:0.007813,\ns1.ts\n#EXT-X-ENDLIST\n"
    )
    streaming = MediaStreaming(BondRegistry())
    assert not streaming.has_provider()
    with pytest.raises(LookupError, match="Media streaming provider is not configured"):
        streaming.generate_manifest(segments)
    provider = HLSStreaming(HLSConfig(hls_version=6, segment_duration=3))
    streaming.set_provider(provider)
    assert streaming.has_provider() and streaming.get_provider() is provider
    playlist = streaming.generate_manifest(segments, {"segmentDuration": 7})
    assert "#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:7\n" in playlist


@pytest.fixture
def input_media(tmp_path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("FFmpeg executable is unavailable")
    source = tmp_path / "fixture.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=cyan:s=128x96:r=24:d=2.5",
            "-an",
            "-c:v",
            "libx264",
            "-g",
            "24",
            "-keyint_min",
            "24",
            "-sc_threshold",
            "0",
            str(source),
        ],
        check=True,
        timeout=20,
    )
    return ffmpeg, source


async def test_ffmpeg_hls_from_bytes_file_and_transcode(tmp_path, input_media):
    ffmpeg, source = input_media
    base = tmp_path / "output"
    custom = tmp_path / "custom"
    config = HLSConfig(ffmpeg_path=ffmpeg, output_base_path=base, segment_duration=1)
    provider = HLSStreaming(config)
    streaming = MediaStreaming(BondRegistry())
    streaming.set_provider(provider)
    manifest = await streaming.create_stream(
        source.read_bytes(), {"outputPath": str(custom)}
    )
    assert manifest["duration"] == 3 and manifest["protocol"] == "hls"
    assert [segment["index"] for segment in manifest["segments"]] == [0, 1, 2]
    assert manifest["manifestUri"] == f"/{manifest['id']}/index.m3u8"
    path = custom / manifest["id"]
    assert not (path / "input.tmp").exists()
    assert "seg-002.ts" in (path / "index.m3u8").read_text()
    assert (await streaming.get_segment(manifest["id"], 1)).startswith(b"G")
    local = await streaming.create_stream(source)
    assert await HLSStreaming(config).get_segment(
        local["id"], 0
    ) == await streaming.get_segment(local["id"], 0)
    transcoded = await streaming.transcode(
        source,
        [
            {
                "name": "small",
                "width": 64,
                "height": 48,
                "videoBitrate": 40_000,
                "audioBitrate": 16_000,
            },
            {
                "name": "large",
                "width": 128,
                "height": 96,
                "videoBitrate": 100_000,
                "audioBitrate": 32_000,
            },
        ],
    )
    assert [variant["profile"] for variant in transcoded["variants"]] == [
        "small",
        "large",
    ]
    assert (base / transcoded["id"] / "master.m3u8").read_text() == (
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=40000,RESOLUTION=64x48,NAME="small"\n'
        f"/{transcoded['id']}/small/index.m3u8\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=128x96,NAME="large"\n'
        f"/{transcoded['id']}/large/index.m3u8\n"
    )
    assert (base / transcoded["id"] / "small" / "seg-000.ts").exists()
    with pytest.raises(ValueError, match="local absolute file"):
        await streaming.create_stream("https://example.test/video.mp4")
    with pytest.raises(ValueError, match="Invalid stream id"):
        await streaming.get_segment("../outside", 0)
    with pytest.raises(ValueError, match="non-negative integer"):
        await streaming.get_segment(local["id"], -1)
    outputs_before = set(base.iterdir())
    with pytest.raises(RuntimeError, match="FFmpeg HLS encoding failed"):
        await streaming.create_stream(b"not a media file")
    assert set(base.iterdir()) == outputs_before
