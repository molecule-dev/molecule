"""Compare the public video command builder and exercise native rendering."""

import asyncio
import json
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_queue import MemoryQueues
from molecule_api.command_process import run_command
from molecule_api.video_render import (
    RenderJobMessage,
    VideoRenderer,
    build_ffmpeg_args,
    create_video_render_routes,
    parse_ffmpeg_progress_seconds,
)

FIXTURE: RenderJobMessage = {
    "jobId": "fixture",
    "timeline": {
        "duration": 2,
        "resolution": {"width": 64, "height": 64},
        "fps": 10,
        "tracks": [
            {
                "id": "footage",
                "kind": "video",
                "clips": [
                    {
                        "id": "clip",
                        "source": "/media/movie.mp4",
                        "start": 0,
                        "duration": 2,
                        "sourceStart": 1,
                    }
                ],
                "effects": [
                    {"id": "fade", "kind": "fade-in", "start": 0, "duration": 0.25},
                    {
                        "id": "crop",
                        "kind": "crop",
                        "start": 0.5,
                        "duration": 1,
                        "params": {"width": 32, "height": 24, "x": 2, "y": 8},
                    },
                ],
            }
        ],
    },
    "options": {
        "outputPath": "/output/clip.webm",
        "format": "webm",
        "codec": "libvpx-vp9",
        "crf": 23,
    },
}


def test_video_args_match_original_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/utilities/video-render/src/buildFfmpegArgs.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Requires Node.js and the public video builder")
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs'
const { buildFfmpegArgs } = await import(process.argv[1])
console.log(JSON.stringify(buildFfmpegArgs(JSON.parse(readFileSync(0, 'utf8')))))
""",
            source.as_uri(),
        ],
        input=json.dumps(FIXTURE),
        check=True,
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert list(build_ffmpeg_args(FIXTURE)) == json.loads(result.stdout)
    assert (
        parse_ffmpeg_progress_seconds("frame=10 time=01:02:03.50 bitrate=42") == 3723.5
    )
    assert parse_ffmpeg_progress_seconds("time=N/A") is None


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="Requires native ffmpeg")
async def test_native_video_queue_renders_and_publishes_only_confined_output(tmp_path):
    media, output = tmp_path / "media", tmp_path / "exports"
    media.mkdir()
    output.mkdir()
    clip_file = media / "clip.mp4"
    fixture = await run_command(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=48x48:r=10:d=0.5",
            "-c:v",
            "libx264",
            str(clip_file),
        ],
        timeout=10,
    )
    assert fixture.code == 0
    queues = MemoryQueues()
    bonds = BondRegistry()
    bonds.bond("queue", queues)
    renderer = VideoRenderer(bonds)
    app = FastAPI()
    app.include_router(
        create_video_render_routes(renderer, media_root=media, output_dir=output)
    )
    unsubscribe = renderer.start_worker()
    timeline = {
        **FIXTURE["timeline"],
        "duration": 0.5,
        "tracks": [
            {
                "id": "visual",
                "kind": "video",
                "clips": [
                    {"id": "file", "source": "clip.mp4", "start": 0, "duration": 0.5},
                ],
            }
        ],
    }
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://localhost"
        ) as client:
            accepted = await client.post(
                "/render/video",
                json={
                    "timeline": timeline,
                    "options": {
                        "outputPath": str(clip_file),
                        "format": "mp4",
                        "jobId": "ignored",
                    },
                },
            )
            assert accepted.status_code == 202
            queued = accepted.json()
            assert queued["status"] == "queued" and queued["jobId"] != "ignored"
            route = "/render/jobs/" + queued["jobId"]
            async with asyncio.timeout(15):
                while True:
                    status = (await client.get(route)).json()
                    if status["status"] in ("completed", "failed"):
                        break
                    await asyncio.sleep(0.05)
            assert status["status"] == "completed" and status["progress"] == 1
            rendered = Path(status["outputUrl"])
            assert rendered.parent == output and rendered != clip_file
            assert rendered.read_bytes()[4:8] == b"ftyp"
            assert (await client.get("/render/jobs/missing")).status_code == 404
            timeline["tracks"][0]["clips"][0]["source"] = (
                "https://example.test/outside.mp4"
            )
            assert (
                await client.post("/render/video", json={"timeline": timeline})
            ).status_code == 400
    finally:
        unsubscribe()
        await queues.close()


async def test_video_cancel_terminates_the_active_runner_before_publication(tmp_path):
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def runner(argv, progress):
        try:
            Path(argv[-1]).write_bytes(b"fixture pending")
            await progress(1)
            started.set()
            await asyncio.Future()
        finally:
            stopped.set()

    renderer = VideoRenderer(BondRegistry(), runner=runner)
    output = tmp_path / "replacement.mp4"
    output.write_bytes(b"original")
    job = {**FIXTURE, "options": {**FIXTURE["options"], "outputPath": str(output)}}
    task = asyncio.create_task(renderer.process_render_job(job))
    await asyncio.wait_for(started.wait(), 3)
    status = await renderer.get_render_status("fixture")
    assert status["status"] == "rendering" and status["progress"] == 0.5
    assert (await renderer.cancel_render("fixture"))["status"] == "cancelled"
    assert (await asyncio.wait_for(task, 3))["status"] == "cancelled"
    assert stopped.is_set() and output.read_bytes() == b"original"
    assert list(tmp_path.iterdir()) == [output]
