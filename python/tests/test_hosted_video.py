"""Exercise the LTX and MiniMax video contracts through a loopback HTTP server."""

import json
import os
from base64 import b64encode
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.ai_video_generation import VideoUpscaleProvider
from molecule_api.bonds.ltx_video import LtxVideo, LtxVideoError
from molecule_api.bonds.minimax_video import MinimaxVideo, MinimaxVideoError
from molecule_api.http import ApiError

JPEG = b"\xff\xd8\xfffixture"
ASSET = "https://storage.example.test/asset.mp4"


@pytest.fixture
def video_server(monkeypatch):
    token = uuid4().hex
    calls = Counter()
    bodies = []

    class Handler(BaseHTTPRequestHandler):
        def answer(self, status, payload):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        def do_POST(self):
            calls[self.path] += 1
            if self.headers.get("Authorization") != f"Bearer {token}":
                return self.answer(401, {})
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path == "/broker/v1/upload":
                assert not raw and self.headers.get("Content-Type") is None
                return self.answer(
                    200,
                    {
                        "upload_url": f"http://127.0.0.1:{self.server.server_port}/bucket?signature=synthetic",
                        "storage_uri": "ltx:fixture-frame",
                        "required_headers": {"x-storage-mode": "write"},
                    },
                )
            body = json.loads(raw)
            bodies.append(body)
            if self.path == "/broker/v2/video_generation":
                return self.answer(200, {"task_id": "task/é"})
            assert self.path in {
                "/broker/v2/text-to-video",
                "/broker/v2/image-to-video",
            }
            if body["prompt"] == "vendor failure":
                return self.answer(429, {"error": {"message": token}})
            return self.answer(202, {"id": "job/clip id", "created_at": "2026-01-01"})

        def do_PUT(self):
            calls[self.path] += 1
            assert self.path == "/bucket?signature=synthetic"
            assert self.headers.get("Authorization") is None
            assert self.headers.get("x-storage-mode") == "write"
            assert self.headers.get("Content-Type") == "image/jpeg"
            assert self.rfile.read(int(self.headers["Content-Length"])) == JPEG
            return self.answer(200, {})

        def do_GET(self):
            calls[self.path] += 1
            if self.headers.get("Authorization") != f"Bearer {token}":
                return self.answer(401, {})
            if self.path == "/broker/v2/image-to-video/job/clip%20id":
                if calls[self.path] == 1:
                    return self.answer(200, {"status": "pending"})
                return self.answer(
                    200, {"status": "completed", "result": {"video_url": ASSET}}
                )
            if self.path == "/broker/v2/query/video_generation/task/%C3%A9":
                return self.answer(
                    200,
                    {
                        "task": {
                            "id": "task/é",
                            "status": "succeeded",
                            "model": "MiniMax-H3-Max",
                            "created_at": 50,
                            "updated_at": 55,
                            "duration": 5,
                            "content": {"url": ASSET},
                        }
                    },
                )
            if self.path.endswith("/cancelled"):
                return self.answer(
                    200,
                    {
                        "task": {
                            "id": "cancelled",
                            "status": "cancelled",
                            "error": {"message": token},
                        }
                    },
                )
            return self.answer(200, {"status": "completed"})

        def log_message(self, _format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}/broker/"
            for key in ("LTXV_API_KEY", "MINIMAX_API_KEY"):
                monkeypatch.setenv(key, token)
            for key in ("LTX_BASE_URL", "MINIMAX_BASE_URL"):
                monkeypatch.setenv(key, base)
            yield calls, bodies, token
        finally:
            server.shutdown()
            worker.join()


async def test_ltx_wire_jobs_and_unsigned_upload(video_server):
    calls, bodies, token = video_server
    provider = LtxVideo()
    job = await provider.generate(
        {
            "prompt": "waves",
            "image": JPEG,
            "width": 720,
            "height": 1280,
            "fps": 23.5,
            "generateAudio": False,
            "cameraMotion": "static",
        }
    )
    assert not isinstance(provider, VideoUpscaleProvider)
    assert job == {
        "id": "ltx/image-to-video/ltx-2-5-fast/job/clip id",
        "createdAt": "2026-01-01",
        "model": "ltx-2-5-fast",
    }
    assert bodies == [
        {
            "prompt": "waves",
            "model": "ltx-2-5-fast",
            "duration": None,
            "resolution": "720x1280",
            "fps": 24,
            "generate_audio": False,
            "camera_motion": "static",
            "image_uri": "ltx:fixture-frame",
        }
    ]
    assert calls["/bucket?signature=synthetic"] == 1
    assert (await provider.get_status(job["id"]))["status"] == "pending"
    assert (await provider.get_status(job["id"]))["result"] == {
        "url": ASSET,
        "mimeType": "video/mp4",
    }
    await provider.generate(
        {
            "prompt": "clouds",
            "image": " https://example.test/first.png ",
            "model": "ltx-2-3-pro",
            "durationSeconds": 4.5,
        }
    )
    assert bodies[-1]["image_uri"] == "https://example.test/first.png"
    assert bodies[-1]["duration"] == 5
    with pytest.raises(LtxVideoError) as failure:
        await provider.generate({"prompt": "vendor failure"})
    assert failure.value.status == 429 and token not in str(failure.value)
    assert calls["/broker/v2/text-to-video"] == 1
    with pytest.raises(LtxVideoError, match="without a video URL") as missing:
        await provider.get_status("ltx/text-to-video/ltx-2-5-pro/missing")
    assert missing.value.status == 502


async def test_minimax_wire_generation_and_task_lifecycle(video_server):
    calls, bodies, token = video_server
    provider = MinimaxVideo(
        default_model="MiniMax-H3-Max", prompt_expansion_mode="quality"
    )
    assert not isinstance(provider, VideoUpscaleProvider)
    job = await provider.generate(
        {"prompt": "hills", "image": JPEG, "resolution": "768x1280"}
    )
    assert job == {"id": "task/é", "model": "MiniMax-H3-Max"}
    assert bodies[-1] == {
        "model": "MiniMax-H3-Max",
        "duration": 5,
        "resolution": "768P",
        "ratio": "adaptive",
        "extra": {"prompt_expansion_mode": "quality"},
        "content": [
            {"type": "text", "text": "hills"},
            {
                "type": "image_url",
                "image_url": {"url": "data:image/jpeg;base64,/9j/Zml4dHVyZQ=="},
                "role": "first_frame",
            },
        ],
    }
    complete = await provider.get_status(job["id"])
    assert complete["status"] == "completed"
    assert complete["createdAt"] == "1970-01-01T00:00:50.000Z"
    assert complete["completedAt"] == "1970-01-01T00:00:55.000Z"
    assert complete["result"] == {
        "url": ASSET,
        "mimeType": "video/mp4",
        "durationSeconds": 5,
    }
    cancelled = await provider.get_status("cancelled")
    assert cancelled["status"] == "failed" and cancelled["error"] == {
        "message": "[redacted]",
        "type": "cancelled",
    }
    assert token not in json.dumps(cancelled)
    await MinimaxVideo().generate({"prompt": "hills", "resolution": "1440x2560"})
    assert bodies[-1]["ratio"] == "9:16" and bodies[-1]["resolution"] == "2K"
    assert calls["/broker/v2/video_generation"] == 2


async def test_video_validations_and_configuration_do_not_submit(
    video_server, monkeypatch
):
    calls, _, _ = video_server
    with pytest.raises(LtxVideoError, match="required"):
        await LtxVideo(default_model="ltx-2-3-fast").generate({"prompt": "test"})
    with pytest.raises(LtxVideoError, match="finite"):
        await LtxVideo().generate({"prompt": "test", "durationSeconds": float("nan")})
    with pytest.raises(MinimaxVideoError, match="does not support"):
        await MinimaxVideo(default_model="MiniMax-H3-Lite").generate(
            {"prompt": "test", "image": JPEG}
        )
    with pytest.raises(MinimaxVideoError, match="between 5 and 15"):
        await MinimaxVideo(default_model="MiniMax-H3-Max").generate(
            {"prompt": "test", "durationSeconds": 4}
        )
    with pytest.raises(MinimaxVideoError, match="2K"):
        await MinimaxVideo(default_model="MiniMax-H3-Highspeed").generate(
            {"prompt": "test", "resolution": "2560x1440"}
        )
    with pytest.raises(MinimaxVideoError, match="only|requires"):
        await MinimaxVideo(prompt_expansion_mode="quality").generate({"prompt": "test"})
    with pytest.raises(MinimaxVideoError, match="task id"):
        await MinimaxVideo().get_status("malformed//handle")
    monkeypatch.delenv("MINIMAX_API_KEY")
    with pytest.raises(ApiError) as missing:
        await MinimaxVideo().generate({"prompt": "test"})
    assert missing.value.status == 503 and missing.value.key == "config.notConfigured"
    assert not calls


@pytest.mark.parametrize("name", ["minimax", "ltx"])
async def test_hosted_video_matches_original_protocol(
    name, video_server, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original API dependencies are required")
    calls, bodies, token = video_server
    if name == "minimax":
        base_url = os.environ["MINIMAX_BASE_URL"]
        params = {"prompt": "hills", "resolution": "768x1280", "image": JPEG}
        config = {"defaultModel": "MiniMax-H3-Max", "promptExpansionMode": "quality"}
        provider = MinimaxVideo(
            default_model="MiniMax-H3-Max", prompt_expansion_mode="quality"
        )
    else:
        base_url = os.environ["LTX_BASE_URL"]
        params = {
            "prompt": "waves",
            "image": JPEG,
            "width": 720,
            "height": 1280,
            "fps": 23.5,
            "generateAudio": False,
            "cameraMotion": "static",
        }
        config = {}
        provider = LtxVideo()
    created = await provider.generate(params)
    status = await provider.get_status(created["id"])
    if status["status"] == "pending":
        status = await provider.get_status(created["id"])
    original = await run_original_provider(
        f"bonds/ai-video-generation/{name}",
        """
        const video = provider.createProvider({...data.config,apiKey:data.key,baseUrl:data.baseUrl});
        const job = await video.generate({...data.params,image:Buffer.from(data.params.image,'base64')});
        const result = await video.getStatus(job.id);
        process.stdout.write(JSON.stringify({job,result}));
        """,
        {
            "baseUrl": base_url,
            "key": token,
            "params": {**params, "image": b64encode(JPEG).decode()},
            "config": config,
        },
        fixtures=(fixture,),
    )
    assert original == {"job": created, "result": status}
    assert len(bodies) == 2 and bodies[0] == bodies[1]
    if name == "ltx":
        assert calls["/bucket?signature=synthetic"] == 2
