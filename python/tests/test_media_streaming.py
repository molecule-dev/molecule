"""Exercise playlists and local HLS encoding with the actual FFmpeg executable."""

import shutil
import subprocess
from hashlib import sha256

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.hls_streaming import (
    HLSConfig,
    HLSStreaming,
    assert_safe_path_component,
    assert_segment_index,
    generate_media_playlist,
    resolve_within_base,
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


async def test_hls_matches_original_ffmpeg_bytes_and_playlists(
    tmp_path,
    input_media,
    run_original_provider,
):
    ffmpeg, source = input_media
    profiles = [
        {
            "name": "fixed",
            "width": 64,
            "height": 48,
            "videoBitrate": 40_000,
            "audioBitrate": 16_000,
        },
        {
            "name": "auto",
            "width": -2,
            "height": 48,
            "videoBitrate": 52_000,
            "audioBitrate": 16_000,
        },
    ]
    reference = await run_original_provider(
        "bonds/media-streaming/hls",
        """
        const {readFile, unlink} = await import('node:fs/promises');
        const {createHash} = await import('node:crypto');
        const {join} = await import('node:path');
        const hash = bytes => createHash('sha256').update(bytes).digest('hex');
        const strip = (data, id) => JSON.parse(JSON.stringify(data).replaceAll(id, '<stream>'));
        const options = {
          ffmpegPath: data.ffmpeg, outputBasePath: data.base, segmentDuration: 1, hlsVersion: 6,
        };
        const subject = provider.createProvider(options);
        const manifest = await subject.createStream(await readFile(data.source));
        const segments = await Promise.all(manifest.segments.map(
          item => subject.getSegment(manifest.id, item.index).then(hash),
        ));
        const fallback = hash(await provider.createProvider(options).getSegment(manifest.id, 0));
        await unlink(join(data.base, manifest.id, 'seg-000.ts'));
        const cached = hash(await subject.getSegment(manifest.id, 0));
        const playlist = subject.generateManifest(manifest.segments).replaceAll(manifest.id, '<stream>');
        const variants = await subject.transcode(data.source, data.profiles);
        const master = (await readFile(join(data.base, variants.id, 'master.m3u8'), 'utf8'))
          .replaceAll(variants.id, '<stream>');
        const video = await Promise.all(data.profiles.map(
          profile => readFile(join(data.base, variants.id, profile.name, 'seg-000.ts')).then(hash),
        ));
        const paths = [
          provider.assertSafePathComponent('variant_1.0', 'profile name'),
          provider.assertSegmentIndex(12),
          provider.resolveWithinBase(data.base, 'variant_1.0'),
        ];
        process.stdout.write(JSON.stringify({
          manifest: strip(manifest, manifest.id), segments, fallback, cached, playlist,
          variants: strip(variants, variants.id), master, video, paths,
        }));
        """,
        {
            "ffmpeg": ffmpeg,
            "source": str(source),
            "base": str(tmp_path / "original"),
            "profiles": profiles,
        },
    )
    base = tmp_path / "python"
    options = HLSConfig(
        ffmpeg_path=ffmpeg, output_base_path=base, segment_duration=1, hls_version=6
    )
    subject = HLSStreaming(options)
    manifest = await subject.create_stream(source.read_bytes())
    stream_id = manifest["id"]
    segments = [
        sha256(await subject.get_segment(stream_id, item["index"])).hexdigest()
        for item in manifest["segments"]
    ]
    fallback = sha256(await HLSStreaming(options).get_segment(stream_id, 0)).hexdigest()
    (base / stream_id / "seg-000.ts").unlink()
    cached = sha256(await subject.get_segment(stream_id, 0)).hexdigest()
    playlist = subject.generate_manifest(manifest["segments"]).replace(
        stream_id, "<stream>"
    )
    variants = await subject.transcode(source, profiles)
    transcoded = base / variants["id"]
    master = (
        (transcoded / "master.m3u8").read_text().replace(variants["id"], "<stream>")
    )
    video = [
        sha256((transcoded / item["name"] / "seg-000.ts").read_bytes()).hexdigest()
        for item in profiles
    ]
    assert (
        assert_safe_path_component("variant_1.0", "profile name")
        == reference["paths"][0]
    )
    assert assert_segment_index(12) == reference["paths"][1]
    assert (
        resolve_within_base(base, "variant_1.0").relative_to(base).as_posix()
        == reference["paths"][2].split("/")[-1]
    )
    reference.pop("paths")
    assert reference == {
        "manifest": {
            **manifest,
            "id": "<stream>",
            "manifestUri": manifest["manifestUri"].replace(stream_id, "<stream>"),
            "segments": [
                {**part, "uri": part["uri"].replace(stream_id, "<stream>")}
                for part in manifest["segments"]
            ],
        },
        "segments": segments,
        "fallback": fallback,
        "cached": cached,
        "playlist": playlist,
        "variants": {
            **variants,
            "id": "<stream>",
            "masterManifestUri": variants["masterManifestUri"].replace(
                variants["id"], "<stream>"
            ),
            "variants": [
                {**item, "uri": item["uri"].replace(variants["id"], "<stream>")}
                for item in variants["variants"]
            ],
        },
        "master": master,
        "video": video,
    }
