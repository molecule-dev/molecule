"""Compare the public scene snapshot and render real animated files."""

import asyncio
import io
import json
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from molecule_api.animation_render import (
    AnimationDocument,
    AnimationRenderer,
    NativeFfmpeg,
    canvas_adapter,
    create_animation_routes,
    snapshot_at_time,
    to_lottie,
)

DOC: AnimationDocument = {
    "width": 32,
    "height": 32,
    "duration": 0.75,
    "fps": 4,
    "layers": [
        {
            "id": "box",
            "kind": "rect",
            "shape": {"x": 1, "y": 1, "width": 10, "height": 10, "fill": "#ff0000"},
            "tracks": {
                "transform.x": [
                    {"time": 0, "value": 0, "easing": "ease-in-out"},
                    {"time": 0.5, "value": 10},
                ],
                "transform.y": [{"time": 0, "value": 0}, {"time": 0.5, "value": 4}],
                "transform.opacity": [{"time": 0, "value": 0.8}],
                "fill": [
                    {"time": 0, "value": "#f00"},
                    {"time": 0.5, "value": "#0000ffff"},
                ],
            },
        }
    ],
}


def test_lottie_and_snapshots_match_typescript(tmp_path):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/utilities/animation-renderer/src"
    )
    if node is None or not source.is_dir():
        pytest.skip("Requires Node.js and the public animation source")
    for module in ("snapshot", "interpolate", "lottie"):
        program = (
            (source / f"{module}.ts")
            .read_text()
            .replace("./interpolate.js", "./interpolate.ts")
        )
        (tmp_path / f"{module}.ts").write_text(program)
    script = """
import { readFileSync } from 'node:fs'
const doc = JSON.parse(readFileSync(0, 'utf8'))
const { snapshotAtTime } = await import(process.argv[1] + '/snapshot.ts')
const { toLottie } = await import(process.argv[1] + '/lottie.ts')
console.log(JSON.stringify([
  toLottie(doc, {fps:4,width:32,height:32}),
  ...[-1,0,0.25,0.5,1].map(time => snapshotAtTime(doc,time))
]))
"""
    output = subprocess.run(
        [node, "--input-type=module", "-e", script, tmp_path.as_uri()],
        input=json.dumps(DOC),
        check=True,
        capture_output=True,
        text=True,
        timeout=12,
    )
    assert [
        to_lottie(DOC, fps=4, width=32, height=32),
        *(snapshot_at_time(DOC, time) for time in [-1, 0, 0.25, 0.5, 1]),
    ] == json.loads(output.stdout)


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="Requires native ffmpeg")
async def test_real_animation_gif_and_mp4_with_progress():
    pytest.importorskip("pyvips")
    image = pytest.importorskip("PIL.Image")
    renderer = AnimationRenderer(
        canvas=canvas_adapter, ffmpeg=NativeFfmpeg(), concurrency=1
    )
    gif = renderer.render_animation(DOC, {"format": "gif", "jobId": "fixture-gif"})
    assert gif.status == "queued"
    mp4 = renderer.render_animation(DOC, {"format": "mp4", "jobId": "fixture-mp4"})
    first, second = await asyncio.wait_for(asyncio.gather(gif.done, mp4.done), 30)
    decoded = image.open(io.BytesIO(first["buffer"]))
    assert decoded.format == "GIF" and decoded.n_frames == 3
    assert second["buffer"][4:8] == b"ftyp" and second["frameCount"] == 3
    assert renderer.get_render_status(mp4.id) == {
        "id": mp4.id,
        "format": "mp4",
        "status": "complete",
        "totalFrames": 3,
        "framesRendered": 3,
        "contentType": "video/mp4",
        "extension": "mp4",
    }


async def test_animation_asgi_status_cancellation_and_failed_adapter():
    renderer = AnimationRenderer()
    app = FastAPI()
    app.include_router(create_animation_routes(renderer))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        accepted = await client.post(
            "/animation/render", json={"doc": DOC, "options": {"jobId": "json"}}
        )
        assert accepted.status_code == 202
        assert accepted.json() == {
            "id": "json",
            "status": "queued",
            "format": "lottie",
            "totalFrames": 3,
        }
        for _ in range(10):
            status = await client.get("/animation/render/json")
            if status.json()["status"] == "complete":
                break
            await asyncio.sleep(0)
        assert status.json()["status"] == "complete"
        assert (await client.delete("/animation/render/json")).status_code == 409
        assert (await client.get("/animation/render/missing")).status_code == 404
        assert (
            await client.post("/animation/render", json={"doc": {"layers": []}})
        ).status_code == 400

    job = renderer.render_animation(DOC, {"format": "mp4"})
    with pytest.raises(RuntimeError, match="requires canvas"):
        await job.done
    assert renderer.get_render_status(job.id)["status"] == "failed"
    stopped = renderer.render_animation(DOC)
    assert renderer.cancel_render(stopped.id)
    with pytest.raises(asyncio.CancelledError):
        await stopped.done
    assert renderer.get_render_status(stopped.id)["status"] == "cancelled"
