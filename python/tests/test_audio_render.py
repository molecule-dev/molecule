"""Compare the public audio graph and render through a real ffmpeg worker."""

import asyncio
import json
import os
import shutil
import struct
import subprocess
import wave
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.audio_render import (
    AudioRenderer,
    AudioSession,
    build_ffmpeg_args,
    create_audio_render_routes,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_queue import MemoryQueues

SESSION: AudioSession = {
    "duration": 2,
    "masterVolume": 0.75,
    "channels": [
        {
            "id": "voice",
            "volume": 0.5,
            "pan": 0.25,
            "clips": [
                {
                    "audioUrl": "/media/dialogue.wav",
                    "startTime": 0.333,
                    "duration": 0.9,
                    "sourceOffset": 0.1,
                },
                {
                    "audioUrl": "/media/dialogue-2.wav",
                    "startTime": 1.2,
                    "duration": 0.4,
                },
            ],
            "effects": [
                {"kind": "gain", "params": {"gain": "2.2"}},
                {"kind": "lowpass", "params": {"f": 500}},
                {"kind": "highpass"},
                {"kind": "reverb"},
                {"kind": "future"},
            ],
        },
        {
            "id": "other",
            "clips": [{"audioUrl": "/media/bed.wav", "startTime": 0, "duration": 2}],
        },
        {
            "id": "muted",
            "muted": True,
            "clips": [{"audioUrl": "/media/skip.wav", "startTime": 0, "duration": 2}],
        },
    ],
}


def test_audio_ffmpeg_arguments_match_original_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/utilities/audio-render/src/ffmpegCommand.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Requires Node.js and the original public audio builder")
    args = {"format": "mp3", "sampleRate": 22050, "channels": 1, "bitrate": "128k"}
    script = """
import { readFileSync } from 'node:fs'
const { buildFfmpegArgs } = await import(process.argv[1])
const { session, options } = JSON.parse(readFileSync(0, 'utf8'))
console.log(JSON.stringify(buildFfmpegArgs(session, options, '/output/fixture.mp3')))
"""
    completed = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri()],
        input=json.dumps({"session": SESSION, "options": args}),
        check=True,
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert build_ffmpeg_args(SESSION, args, "/output/fixture.mp3") == json.loads(
        completed.stdout
    )
    modified = {
        "duration": 1,
        "channels": [
            {
                "id": "input",
                "clips": [
                    {
                        "audioUrl": "../outside.wav",
                        "startTime": 0,
                        "duration": 1,
                    }
                ],
            }
        ],
    }
    with pytest.raises(ValueError, match="invalid path"):
        build_ffmpeg_args(modified, args, "/output/fixture.mp3")


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None, reason="Native ffmpeg is unavailable"
)
async def test_original_and_python_render_identical_audio_through_the_queue(
    tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_AUDIO_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original queue dependencies are required")
    media = tmp_path / "input.wav"
    with wave.open(str(media), "wb") as source:
        source.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        source.writeframes(struct.pack("<hhh", 500, 3000, -2000) * 2400)
    session = {
        "duration": 1,
        "channels": [
            {
                "id": "lead",
                "volume": 0.8,
                "clips": [{"audioUrl": str(media), "startTime": 0.25, "duration": 0.5}],
            }
        ],
    }
    options = {"format": "wav", "sampleRate": 8000, "channels": 1}
    original_file, original_cancelled = (
        tmp_path / "native.wav",
        tmp_path / "native-cancel.wav",
    )
    reference = await run_original_provider(
        "utilities/audio-render",
        """
        const queue=await import('@molecule/api-queue');
        const memory=await import('@molecule/api-queue-memory');
        queue.setProvider(memory.provider);
        const started=await provider.renderAudio(data.session,{...data.options,outputPath:data.output});
        const dropped=await provider.renderAudio(data.session,{...data.options,outputPath:data.cancelled});
        const initial = [started.status,dropped.status];
        const didCancel=provider.cancelRender(dropped.id);
        const events=[];
        let unsubscribe;
        try {
          await new Promise(resolve=> {
            unsubscribe=provider.startAudioRenderWorker({
              onJobComplete(result) {
                events.push([result.status,result.exitCode??null]);
                if (events.length===2) resolve();
              },
            });
          });
        } finally { unsubscribe?.(); }
        process.stdout.write(JSON.stringify({initial,didCancel,events,
          states:[provider.getRenderStatus(started.id).status,provider.getRenderStatus(dropped.id).status]}));
        """,
        {
            "session": session,
            "options": options,
            "output": str(original_file),
            "cancelled": str(original_cancelled),
        },
        fixtures=(fixture,),
    )
    python_file, python_cancelled = (
        tmp_path / "python.wav",
        tmp_path / "python-cancel.wav",
    )
    bonds = BondRegistry()
    queues = MemoryQueues()
    bonds.bond("queue", queues)
    renderer = AudioRenderer(bonds)
    started = await renderer.render_audio(
        session, {**options, "outputPath": str(python_file)}
    )
    dropped = await renderer.render_audio(
        session, {**options, "outputPath": str(python_cancelled)}
    )
    initial = [started["status"], dropped["status"]]
    did_cancel = renderer.cancel_render(dropped["id"])
    completed = asyncio.Queue()
    unsubscribe = renderer.start_audio_render_worker(
        on_job_complete=completed.put_nowait
    )
    try:
        events = [await asyncio.wait_for(completed.get(), 15) for _ in range(2)]
    finally:
        unsubscribe()
    assert reference == {
        "initial": initial,
        "didCancel": did_cancel,
        "events": [[event["status"], event.get("exitCode")] for event in events],
        "states": [
            renderer.get_render_status(job["id"])["status"]
            for job in (started, dropped)
        ],
    }
    assert original_file.read_bytes() == python_file.read_bytes()
    assert not original_cancelled.exists() and not python_cancelled.exists()
    await queues.close()


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None, reason="Native ffmpeg is unavailable"
)
async def test_native_audio_queue_render_and_confined_asgi_api(tmp_path):
    media, output = tmp_path / "media", tmp_path / "output"
    media.mkdir()
    output.mkdir()
    with wave.open(str(media / "input.wav"), "wb") as source:
        source.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        source.writeframes(struct.pack("<h", 3000) * 8000)

    bonds = BondRegistry()
    queues = MemoryQueues()
    bonds.bond("queue", queues)
    renderer = AudioRenderer(bonds)
    app = FastAPI()
    app.include_router(
        create_audio_render_routes(renderer, media_root=media, output_dir=output)
    )
    session = {
        "duration": 1,
        "channels": [
            {
                "id": "track",
                "clips": [
                    {"audioUrl": "input.wav", "startTime": 0.25, "duration": 0.5}
                ],
            }
        ],
    }
    outside = tmp_path / "outside.wav"
    outside.write_bytes(b"not media")
    (media / "escape.wav").symlink_to(outside)
    complete = asyncio.Queue()
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://localhost"
        ) as client:
            options = {
                "format": "wav",
                "sampleRate": 8000,
                "channels": 1,
                "outputPath": str(outside),
                "queueName": "untrusted",
                "allowRemoteSources": True,
            }
            response = await client.post(
                "/render/audio", json={"session": session, "options": options}
            )
            assert response.status_code == 202
            first = response.json()
            assert "session" not in first and first["status"] == "queued"
            assert first["queueName"] == "audio-render"
            path = Path(first["outputPath"])
            assert path.parent == output and path.suffix == ".wav"

            cancelled = await client.post(
                "/render/audio", json={"session": session, "options": options}
            )
            descriptor = cancelled.json()
            cancelled_url = "/render/jobs/" + descriptor["id"]
            assert (await client.delete(cancelled_url)).json()["status"] == "cancelled"
            assert (await client.delete(cancelled_url)).status_code == 409

            unsubscribe = renderer.start_audio_render_worker(
                on_job_complete=complete.put_nowait
            )
            try:
                done = await asyncio.wait_for(complete.get(), 15)
                ignored = await asyncio.wait_for(complete.get(), 15)
                assert done["status"] == "completed" and done["jobId"] == first["id"]
                assert ignored["status"] == "cancelled"
                assert not Path(descriptor["outputPath"]).exists()
            finally:
                unsubscribe()

            with wave.open(str(path), "rb") as audio:
                assert audio.getframerate() == 8000 and audio.getnchannels() == 1
                samples = struct.unpack(
                    "<" + "h" * audio.getnframes(), audio.readframes(audio.getnframes())
                )
                assert samples[:2000] == (0,) * 2000
                assert samples[2000:6000] == (3000,) * 4000
            assert (await client.get("/render/jobs/" + first["id"])).json()[
                "status"
            ] == "completed"
            assert (await client.get("/render/jobs/missing")).status_code == 404
            session["channels"][0]["clips"][0]["audioUrl"] = "escape.wav"
            assert (
                await client.post("/render/audio", json={"session": session})
            ).status_code == 400
            assert outside.read_bytes() == b"not media"
    finally:
        await queues.close()
