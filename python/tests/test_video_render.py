"""Compare the public video command builder and exercise native rendering."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_queue import MemoryQueues
from molecule_api.command_process import run_command
from molecule_api.queue import Queues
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
async def test_original_and_python_queued_video_frames_match(
    tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_AUDIO_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original queue dependencies are required")
    source = tmp_path / "source.mp4"
    generated = await run_command(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=64x64:rate=10:duration=1",
            "-c:v",
            "libx264",
            str(source),
        ],
        timeout=10,
    )
    assert generated.code == 0
    native_file, python_file = tmp_path / "native.mp4", tmp_path / "python.mp4"
    timeline = {
        **FIXTURE["timeline"],
        "duration": 1,
        "tracks": [
            {
                "id": "clip",
                "kind": "video",
                "clips": [
                    {"id": "source", "source": str(source), "start": 0, "duration": 1}
                ],
            }
        ],
    }
    reference = await run_original_provider(
        "utilities/video-render",
        """
        const queue=await import('@molecule/api-queue');
        const memory=await import('@molecule/api-queue-memory');
        queue.setProvider(memory.provider);
        const missing=await provider.cancelRender('missing');
        const started=await provider.renderVideo(data.timeline,{outputPath:data.output,jobId:'fixture'});
        let duplicate=false;
        try { await provider.renderVideo(data.timeline,{outputPath:data.output,jobId:'fixture'}); }
        catch (error) { duplicate=/already in use/.test(error.message); }
        const pending=await queue.receive(started.queueName,{maxMessages:2});
        if(pending.length!==1) throw Error('unexpected queued render count');
        const done=await provider.processRenderJob(pending[0].body);
        await pending[0].ack();
        const terminal=await provider.cancelRender(started.jobId);
        process.stdout.write(JSON.stringify({missing,started,duplicate,
          done:[done.status,done.progress],terminal:terminal.status}));
        """,
        {"timeline": timeline, "output": str(native_file)},
        fixtures=(fixture,),
    )
    queues = MemoryQueues()
    bonds = BondRegistry()
    bonds.bond("queue", queues)
    renderer = VideoRenderer(bonds)
    options = {"outputPath": str(python_file), "jobId": "fixture"}
    try:
        missing = await renderer.cancel_render("missing")
        started = await renderer.render_video(timeline, options)
        with pytest.raises(ValueError, match="already in use"):
            await renderer.render_video(timeline, options)
        [pending] = await Queues(bonds).receive(
            started["queueName"], {"maxMessages": 2}
        )
        done = await renderer.process_render_job(pending.body)
        await pending.ack()
        terminal = await renderer.cancel_render(started["jobId"])
    finally:
        await queues.close()
    assert reference == {
        "missing": missing,
        "started": started,
        "duplicate": True,
        "done": [done["status"], done["progress"]],
        "terminal": terminal["status"],
    }
    frames = []
    for output in (native_file, python_file):
        result = await asyncio.to_thread(
            subprocess.run,
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-i",
                str(output),
                "-pix_fmt",
                "yuv420p",
                "-f",
                "rawvideo",
                "-",
            ],
            capture_output=True,
            check=True,
            timeout=10,
        )
        frames.append(result.stdout)
    assert frames[0] and frames[0] == frames[1]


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
