"""Compare the public scene snapshot and render real animated files."""

import asyncio
import io
import json
import os
import shutil
import subprocess
from hashlib import sha256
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
    assert gif.status == "rendering"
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
            "status": "rendering",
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
    with pytest.raises(RuntimeError, match="Canvas adapter required"):
        await job.done
    assert renderer.get_render_status(job.id)["status"] == "failed"
    stopped = renderer.render_animation(DOC)
    assert renderer.cancel_render(stopped.id)
    with pytest.raises(asyncio.CancelledError):
        await stopped.done
    assert renderer.get_render_status(stopped.id)["status"] == "cancelled"


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="Requires native ffmpeg")
async def test_native_render_queue_downloads_and_validation(
    monkeypatch, run_original_provider
):
    packages = os.getenv("MOLECULE_TEST_CANVAS_JS_DIR")
    if not packages:
        pytest.skip("The pinned Node canvas runtime is required")
    monkeypatch.setenv("CANVAS_NODE_PACKAGES", packages)
    invalid = [
        None,
        [],
        {"doc": {}},
        {"doc": {"layers": []}},
        {"doc": {**DOC, "duration": 0}},
        {"doc": DOC, "options": {"format": "avi"}},
        {"doc": {**DOC, "background": None}},
        {"doc": {**DOC, "layers": [{**DOC["layers"][0], "tracks": {"fill": [True]}}]}},
        {"doc": DOC, "options": {"resolution": {"width": 32}}},
        {"doc": DOC, "options": {"fps": 0}},
    ]
    original = await run_original_provider(
        "utilities/animation-renderer",
        """
        import {execFileSync} from 'node:child_process';
        import {createHash} from 'node:crypto';
        import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
        import {tmpdir} from 'node:os';
        import {join} from 'node:path';
        const {renderCanvasDocument} = await import('@molecule/api-canvas-render');
        const hash = buffer => createHash('sha256').update(buffer).digest('hex');
        async function encode(format, frames, {fps}) {
          const directory = mkdtempSync(join(tmpdir(), 'animation-contract-'));
          try {
            for (const [i, frame] of frames.entries()) {
              writeFileSync(join(directory, String(i).padStart(6, '0') + '.png'), frame);
            }
            const output = join(directory, 'export.' + format);
            const codec = format === 'mp4'
              ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
              : ['-loop', '0'];
            execFileSync('ffmpeg', ['-nostdin','-hide_banner','-v','error','-y',
              '-framerate',String(fps),'-i',join(directory,'%06d.png'),...codec,output]);
            return readFileSync(output);
          } finally {
            rmSync(directory, {recursive:true, force:true});
          }
        }
        provider.configureAnimationRenderer({
          canvas:{renderFrame:renderCanvasDocument},
          ffmpeg:{
            encodeGif:(frames, opts) => encode('gif',frames,opts),
            encodeMp4:(frames, opts) => encode('mp4',frames,opts),
          }
        });
        const submit = provider.createAnimationRenderHandler();
        const status = provider.createAnimationStatusHandler();
        const cancel = provider.createAnimationCancelHandler();
        async function call(handler, req) {
          const response = {headers:{}};
          await handler(req, {
            setStatus: code => { response.code = code; },
            setHeader: (name, value) => { response.headers[name.toLowerCase()] = value; },
            sendJson: body => { response.body = body; },
            sendBuffer: buffer => {
              response.body = response.headers['content-type'] === 'application/json'
                ? JSON.parse(buffer) : hash(buffer);
            },
          });
          return response;
        }
        const errors = [];
        for (const body of data.invalid) errors.push(await call(submit, {body}));
        const started = [];
        const ids = ['gif','mp4','lottie'];
        for (const jobId of ids) {
          started.push(await call(submit, {body:{document:data.doc,options:{format:jobId,jobId}}}));
        }
        const duplicate = await call(submit, {body:{doc:data.doc,options:{jobId:'mp4'}}});
        while (ids.some(id => provider.getRenderStatus(id).status !== 'complete')) {
          if (ids.some(id => provider.getRenderStatus(id).status === 'failed')) throw Error('encode failed');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        const snapshots = [];
        const downloads = [];
        for (const id of ids) {
          snapshots.push(await call(status, {params:{id}}));
          downloads.push(await call(status, {params:{id},query:{download:'1'}}));
        }
        delete downloads[2].headers['content-length'];
        console.log(JSON.stringify({errors,started,duplicate,snapshots,downloads,
          finished:await call(cancel,{params:{id:'mp4'}}),
          missing:await call(status,{params:{id:'missing'}}),
        }));
        """,
        {"doc": DOC, "invalid": invalid},
        fixtures=(packages,),
    )
    renderer = AnimationRenderer(canvas=canvas_adapter, ffmpeg=NativeFfmpeg())
    app = FastAPI()
    app.include_router(create_animation_routes(renderer))

    def response(received):
        headers = {}
        if "content-disposition" in received.headers:
            headers = {
                key: received.headers[key]
                for key in ("content-type", "content-length", "content-disposition")
            }
            if received.headers["content-type"] == "application/json":
                headers.pop("content-length")
        body = (
            received.json()
            if received.headers["content-type"] == "application/json"
            else sha256(received.content).hexdigest()
        )
        return {"code": received.status_code, "headers": headers, "body": body}

    submit = "/animation/render"
    ids = ("gif", "mp4", "lottie")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        errors = [
            response(await client.post(submit, content=json.dumps(body)))
            for body in invalid
        ]
        started = [
            response(
                await client.post(
                    submit,
                    json={
                        "document": DOC,
                        "options": {"format": job_id, "jobId": job_id},
                    },
                )
            )
            for job_id in ids
        ]
        duplicate = response(
            await client.post(submit, json={"doc": DOC, "options": {"jobId": "mp4"}})
        )
        async with asyncio.timeout(30):
            while any(
                renderer.get_render_status(job_id)["status"] != "complete"
                for job_id in ids
            ):
                assert all(
                    renderer.get_render_status(job_id)["status"] != "failed"
                    for job_id in ids
                )
                await asyncio.sleep(0.01)
        snapshots = [response(await client.get(f"{submit}/{job_id}")) for job_id in ids]
        downloads = [
            response(await client.get(f"{submit}/{job_id}?download=1"))
            for job_id in ids
        ]
        finished = response(await client.delete(f"{submit}/mp4"))
        missing = response(await client.get(f"{submit}/missing"))
    assert {
        "errors": errors,
        "started": started,
        "duplicate": duplicate,
        "snapshots": snapshots,
        "downloads": downloads,
        "finished": finished,
        "missing": missing,
    } == original
