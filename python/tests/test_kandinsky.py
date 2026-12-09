"""Verify the GPU-hosted Kandinsky bond against a vLLM-Omni HTTP stub."""

import asyncio
import json
import os
from base64 import b64encode
from collections import Counter
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.ai_video_generation import AIVideoGeneration, VideoUpscaleProvider
from molecule_api.bond import BondRegistry
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.kandinsky import KandinskyVideo

VIDEO = b"stub-video-bytes"


@pytest.fixture
def kandinsky(monkeypatch):
    credential = uuid4().hex
    counts = Counter()
    submissions = []

    class Handler(BaseHTTPRequestHandler):
        def send_json(self, status, body):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_POST(self):
            if (
                self.path != "/v1/videos"
                or self.headers.get("Authorization") != f"Bearer {credential}"
            ):
                self.send_json(403, {})
                return
            body = self.rfile.read(int(self.headers["Content-Length"]))
            content_type = self.headers["Content-Type"]
            parts = BytesParser(policy=policy.default).parsebytes(
                f"Content-Type: {content_type}\r\n\r\n".encode() + body
            )
            fields = {
                part.get_param("name", header="Content-Disposition"): (
                    part.get_filename(),
                    part.get_content_type(),
                    part.get_payload(decode=True),
                )
                for part in parts.iter_parts()
            }
            submissions.append(fields)
            self.send_json(
                200,
                {
                    "id": "clip/8" if fields["prompt"][2] != b"invalid-id" else "%2e",
                    "created_at": 1767225600,
                },
            )

        def do_GET(self):
            counts[self.path] += 1
            if self.path == "/v1/videos/clip%2F8":
                status = "queued" if counts[self.path] == 1 else "completed"
                self.send_json(
                    200,
                    {
                        "status": status,
                        "duration_s": 5,
                        "completed_at": 1767225605,
                        "expires_at": 1767225610,
                        "media_type": "video/mp4",
                    },
                )
            elif self.path == "/v1/videos/clip%2F8/content":
                token = self.headers.get("Authorization")
                if token not in {f"Bearer {credential}", f"Bearer {credential[::-1]}"}:
                    self.send_json(403, {})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.end_headers()
                self.wfile.write(
                    VIDEO if token == f"Bearer {credential}" else VIDEO + b"-rotated"
                )
            elif self.path == "/v1/videos/failure":
                self.send_json(
                    503, {"error": {"code": "unavailable", "message": credential}}
                )
            else:
                self.send_json(
                    200,
                    {
                        "status": "failed",
                        "error": {"code": "OOM", "message": credential},
                    },
                )

        def log_message(self, _format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            monkeypatch.setenv(
                "KANDINSKY_BASE_URL", f"http://127.0.0.1:{server.server_port}/v1/"
            )
            monkeypatch.setenv("KANDINSKY_API_KEY", credential)
            monkeypatch.delenv("KANDINSKY_MODEL", raising=False)
            yield counts, submissions, credential
        finally:
            server.shutdown()
            worker.join()


async def test_kandinsky_multipart_submission_and_polling(kandinsky):
    counts, submissions, _ = kandinsky
    client = AIVideoGeneration(BondRegistry())
    assert client.get_provider() is None
    provider = KandinskyVideo()
    client.set_provider(provider)
    assert client.require_provider() is provider
    assert not isinstance(provider, VideoUpscaleProvider)
    job = await provider.generate(
        {
            "prompt": "A test clip",
            "width": 865,
            "height": 481,
            "durationSeconds": 5,
            "generateAudio": False,
            "image": b"\xff\xd8\xffimage",
        }
    )
    assert job["id"] == "clip/8" and job["createdAt"] == "2026-01-01T00:00:00.000Z"
    fields = submissions[0]
    assert fields["input_reference"] == (
        "first-frame.jpg",
        "image/jpeg",
        b"\xff\xd8\xffimage",
    )
    assert {
        key: fields[key][2]
        for key in (
            "size",
            "num_frames",
            "sample_audio",
            "guidance_scale",
            "num_inference_steps",
        )
    } == {
        "size": b"864x480",
        "num_frames": b"121",
        "sample_audio": b"false",
        "guidance_scale": b"1",
        "num_inference_steps": b"10",
    }
    assert (await provider.get_status(job["id"]))["status"] == "pending"
    first, second = await asyncio.gather(
        provider.get_status(job["id"]), provider.get_status(job["id"])
    )
    assert first == second
    assert first["result"] == {
        "data": VIDEO,
        "mimeType": "video/mp4",
        "durationSeconds": 5,
        "expiresAt": "2026-01-01T00:00:10.000Z",
    }
    assert counts["/v1/videos/clip%2F8/content"] == 1
    public = KandinskyVideo(api_key="")
    assert (await public.get_status(job["id"]))["result"]["url"].endswith(
        "/v1/videos/clip%2F8/content"
    )
    assert counts["/v1/videos/clip%2F8/content"] == 1


async def test_kandinsky_validation_and_private_failures(kandinsky):
    counts, submissions, credential = kandinsky
    provider = KandinskyVideo()
    with pytest.raises(VendorError, match="guidance scale"):
        await provider.generate({"prompt": "demo", "guidanceScale": 5})
    with pytest.raises(VendorError, match="must be finite"):
        await provider.generate({"prompt": "demo", "fps": float("inf")})
    with pytest.raises(VendorError, match="Invalid Kandinsky job id"):
        await provider.get_status("path/%2e")
    assert not counts and not submissions
    with pytest.raises(VendorError, match="invalid job id"):
        await provider.generate({"prompt": "invalid-id"})
    with pytest.raises(VendorError) as failed:
        await provider.get_status("failure")
    assert failed.value.status == 503
    response = await provider.get_status("failed-clip")
    assert response["status"] == "failed"
    if credential in str(failed.value) or credential in repr(response):
        pytest.fail("The Kandinsky bond exposed a credential")


async def test_kandinsky_matches_original_multipart_and_content(
    kandinsky, monkeypatch, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original Kandinsky provider dependencies are required")
    counts, submissions, credential = kandinsky
    params = {
        "prompt": "Ocean waves",
        "negativePrompt": "blur",
        "width": 865,
        "height": 481,
        "durationSeconds": 5,
        "fps": 24.0,
        "guidanceScale": 1.0,
        "generateAudio": False,
    }
    image = b"\xff\xd8\xffimage"
    original = await run_original_provider(
        "bonds/ai-video-generation/kandinsky",
        """
        process.env.KANDINSKY_API_KEY = data.key;
        const video = provider.createProvider({baseUrl:data.origin});
        const job = await video.generate({...data.params,image:Buffer.from(data.image,'base64')});
        const pending = await video.getStatus(job.id);
        const serialize = status => ({...status,result:{...status.result,data:status.result.data.toString('base64')}});
        const completed = (await Promise.all([video.getStatus(job.id),video.getStatus(job.id)])).map(serialize);
        process.env.KANDINSKY_API_KEY = data.rotated;
        const rotated = serialize(await video.getStatus(job.id));
        const publicVideo = provider.createProvider({baseUrl:data.origin,apiKey:''});
        const publicStatus = await publicVideo.getStatus(job.id);
        const failed = await video.getStatus('failed-clip');
        let denial;
        try { await video.getStatus('failure'); }
        catch(error) { denial = {status:error.status,code:error.code,message:error.message}; }
        process.stdout.write(JSON.stringify({job,pending,completed,rotated,publicStatus,failed,denial}));
        """,
        {
            "origin": os.environ["KANDINSKY_BASE_URL"],
            "key": credential,
            "rotated": credential[::-1],
            "params": params,
            "image": b64encode(image).decode(),
        },
        fixtures=(fixture,),
    )
    if credential in repr(original) or credential[::-1] in repr(original):
        pytest.fail("The original Kandinsky bond exposed a fixture credential")
    reference_counts, reference_fields = dict(counts), submissions[0]
    counts.clear()
    submissions.clear()

    def serialize(status):
        return {
            **status,
            "result": {
                **status["result"],
                "data": b64encode(status["result"]["data"]).decode(),
            },
        }

    video = KandinskyVideo()
    job = await video.generate({**params, "image": image})
    pending = await video.get_status(job["id"])
    completed = [
        serialize(item)
        for item in await asyncio.gather(
            video.get_status(job["id"]), video.get_status(job["id"])
        )
    ]
    monkeypatch.setenv("KANDINSKY_API_KEY", credential[::-1])
    rotated = serialize(await video.get_status(job["id"]))
    public_status = await KandinskyVideo(api_key="").get_status(job["id"])
    failed = await video.get_status("failed-clip")
    with pytest.raises(VendorError) as denied:
        await video.get_status("failure")
    assert dict(counts) == reference_counts
    assert counts["/v1/videos/clip%2F8/content"] == 2
    assert submissions == [reference_fields]
    assert original == {
        "job": job,
        "pending": pending,
        "completed": completed,
        "rotated": rotated,
        "publicStatus": public_status,
        "failed": failed,
        "denial": {
            "status": denied.value.status,
            "code": denied.value.vendor_code,
            "message": str(denied.value),
        },
    }
