"""Compile video timelines and run their ffmpeg jobs through an app queue."""

import asyncio
import os
import re
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, NotRequired, Protocol, TypedDict, cast
from uuid import uuid4

from fastapi import APIRouter, Request
from fastapi.encoders import jsonable_encoder
from starlette.responses import JSONResponse

from molecule_api.bond import BondRegistry
from molecule_api.media_paths import (
    create_output_path,
    resolve_media_source,
    safe_media_path,
)
from molecule_api.queue import Queues, ReceivedMessage

type VideoRenderFormat = Literal["mp4", "webm"]
type VideoCodec = Literal["libx264", "libx265", "libvpx", "libvpx-vp9", "libaom-av1"]
type VideoEffectKind = Literal[
    "fade-in", "fade-out", "crossfade", "crop", "scale", "volume"
]
type RenderJobState = Literal["queued", "rendering", "completed", "failed", "cancelled"]
type FfmpegRunner = Callable[
    [Sequence[str], Callable[[float], Awaitable[None]]], Awaitable[int]
]

DEFAULT_VIDEO_RENDER_QUEUE = "video-render"
_SAFE_PATH = re.compile(r"[a-zA-Z0-9_./:\-+@%]{1,2048}")
_PROGRESS = re.compile(r"time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)\s")
_FORMATS = frozenset({"mp4", "webm"})
_CODECS = frozenset({"libx264", "libx265", "libvpx", "libvpx-vp9", "libaom-av1"})
_TERMINAL = frozenset({"completed", "failed", "cancelled"})


class VideoResolution(TypedDict):
    width: int
    height: int


class VideoClip(TypedDict):
    id: str
    source: str
    start: float
    duration: float
    sourceStart: NotRequired[float]
    volume: NotRequired[float]
    muted: NotRequired[bool]


class VideoEffect(TypedDict):
    id: str
    kind: VideoEffectKind
    start: float
    duration: float
    params: NotRequired[dict[str, float]]


class VideoTrack(TypedDict):
    id: str
    kind: Literal["video", "audio"]
    clips: list[VideoClip]
    effects: NotRequired[list[VideoEffect]]
    volume: NotRequired[float]
    muted: NotRequired[bool]


class VideoTimeline(TypedDict):
    duration: float
    resolution: VideoResolution
    fps: float
    tracks: list[VideoTrack]
    background: NotRequired[str]


class RenderVideoOptions(TypedDict):
    outputPath: str
    format: NotRequired[VideoRenderFormat]
    resolution: NotRequired[VideoResolution]
    fps: NotRequired[float]
    codec: NotRequired[VideoCodec]
    crf: NotRequired[float]
    queueName: NotRequired[str]
    jobId: NotRequired[str]
    allowRemoteSources: NotRequired[bool]


class RenderJob(TypedDict):
    jobId: str
    status: Literal["queued"]
    queueName: str


class RenderJobStatus(TypedDict):
    status: RenderJobState
    progress: NotRequired[float]
    outputUrl: NotRequired[str]
    error: NotRequired[str]
    startedAt: NotRequired[datetime]
    finishedAt: NotRequired[datetime]


class RenderJobMessage(TypedDict):
    jobId: str
    timeline: VideoTimeline
    options: RenderVideoOptions


def assert_safe_path(value: object, label: str) -> str:
    path = safe_media_path(value, label)
    if not _SAFE_PATH.fullmatch(path):
        raise ValueError(f"{label} is outside the supported video path character set")
    return path


def assert_allowed_format(value: object) -> VideoRenderFormat:
    if not isinstance(value, str) or value not in _FORMATS:
        raise ValueError("Video format must be mp4 or webm")
    return cast(VideoRenderFormat, value)


def assert_allowed_codec(value: object) -> VideoCodec:
    if not isinstance(value, str) or value not in _CODECS:
        raise ValueError("Unsupported video codec")
    return cast(VideoCodec, value)


def assert_finite_non_negative(
    value: object, label: str, maximum: float = 86_400
) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not 0 <= value <= maximum
    ):
        raise ValueError(f"{label} must be a finite number in 0–{maximum:g}")
    return value


def assert_even_dimension(value: object, label: str) -> int:
    number = assert_finite_non_negative(value, label, 8192)
    if number <= 0 or number % 2 != 0:
        raise ValueError(f"{label} must be an even positive dimension")
    return int(number)


def _number(number: float) -> str:
    return str(int(number)) if number == int(number) else str(number)


def _frame_rate(value: object) -> float:
    number = assert_finite_non_negative(value, "video fps", 240)
    if number == 0:
        raise ValueError("Video fps must be positive")
    return number


def effect_to_filter(effect: VideoEffect) -> str:
    start = _number(assert_finite_non_negative(effect["start"], "effect start"))
    duration = _number(
        assert_finite_non_negative(effect["duration"], "effect duration")
    )
    params = effect.get("params", {})
    match effect["kind"]:
        case "fade-in" | "crossfade":
            return f"fade=t=in:st={start}:d={duration}"
        case "fade-out":
            return f"fade=t=out:st={start}:d={duration}"
        case "scale" | "crop":
            width = assert_even_dimension(params.get("width"), "effect width")
            height = assert_even_dimension(params.get("height"), "effect height")
            if effect["kind"] == "scale":
                return f"scale={width}:{height}"
            x = _number(assert_finite_non_negative(params.get("x", 0), "crop x", 8192))
            y = _number(assert_finite_non_negative(params.get("y", 0), "crop y", 8192))
            return f"crop={width}:{height}:{x}:{y}"
        case "volume":
            gain = _number(
                assert_finite_non_negative(params.get("level"), "effect volume", 8)
            )
            return f"volume={gain}"
        case _:
            raise ValueError("Unsupported video effect")


def assert_valid_clip(clip: VideoClip, track_id: str) -> VideoClip:
    if not isinstance(clip.get("id"), str) or not clip["id"]:
        raise ValueError(f"Video track {track_id!r} requires named clips")
    assert_safe_path(clip.get("source"), "clip source")
    for name in ("start", "duration"):
        assert_finite_non_negative(clip.get(name), name)
    assert_finite_non_negative(clip.get("sourceStart", 0), "source start")
    assert_finite_non_negative(clip.get("volume", 1), "clip volume", 8)
    return clip


def assert_valid_track(track: VideoTrack) -> VideoTrack:
    if (
        not isinstance(track.get("id"), str)
        or not track["id"]
        or track.get("kind") not in ("audio", "video")
    ):
        raise ValueError("Video tracks require an id and audio or video kind")
    if not isinstance(track.get("clips"), list):
        raise TypeError("Video track clips must be an array")
    for clip in track["clips"]:
        assert_valid_clip(clip, track["id"])
    for effect in track.get("effects", []):
        effect_to_filter(effect)
    return track


def assert_valid_timeline(timeline: VideoTimeline) -> VideoTimeline:
    assert_finite_non_negative(timeline.get("duration"), "timeline duration")
    assert_even_dimension(timeline["resolution"]["width"], "timeline width")
    assert_even_dimension(timeline["resolution"]["height"], "timeline height")
    _frame_rate(timeline.get("fps"))
    if not isinstance(timeline.get("tracks"), list):
        raise TypeError("Timeline tracks must be an array")
    for track in timeline["tracks"]:
        assert_valid_track(track)
    return timeline


def build_ffmpeg_args(message: RenderJobMessage) -> tuple[str, ...]:
    timeline = assert_valid_timeline(message["timeline"])
    options = message["options"]
    output = assert_safe_path(options["outputPath"], "output path")
    format = assert_allowed_format(options.get("format", "mp4"))
    codec = assert_allowed_codec(
        options.get("codec", "libvpx-vp9" if format == "webm" else "libx264")
    )
    fps = _frame_rate(options.get("fps", timeline["fps"]))
    resolution = options.get("resolution", timeline["resolution"])
    width, height = (
        assert_even_dimension(resolution["width"], "output width"),
        assert_even_dimension(resolution["height"], "output height"),
    )
    protocols = (
        "file,http,https,tcp,tls,crypto"
        if options.get("allowRemoteSources") is True
        else "file"
    )
    argv = ["-nostdin"]
    for track in timeline["tracks"]:
        for clip in track["clips"]:
            if offset := clip.get("sourceStart", 0):
                argv.extend(("-ss", _number(offset)))
            argv.extend(
                (
                    "-t",
                    _number(clip["duration"]),
                    "-protocol_whitelist",
                    protocols,
                    "-i",
                    clip["source"],
                )
            )
    effects = [
        effect_to_filter(effect)
        for track in timeline["tracks"]
        for effect in track.get("effects", [])
    ]
    if effects:
        argv.extend(("-filter_complex", ",".join(effects)))
    argv.extend(("-c:v", codec, "-r", _number(fps), "-s", f"{width}x{height}"))
    if "crf" in options:
        argv.extend(
            (
                "-crf",
                _number(assert_finite_non_negative(options["crf"], "video crf", 63)),
            )
        )
    argv.extend(("-f", format, "-y", output))
    return tuple(argv)


def parse_ffmpeg_progress_seconds(text: str) -> float | None:
    match = next(reversed(list(_PROGRESS.finditer(text + " "))), None)
    if not match:
        return None
    return int(match[1]) * 3600 + int(match[2]) * 60 + float(match[3])


async def default_ffmpeg_runner(
    argv: Sequence[str],
    progress: Callable[[float], Awaitable[None]],
    *,
    executable: str | None = None,
    timeout: float = 600,
) -> int:
    child = await asyncio.create_subprocess_exec(
        executable or os.getenv("FFMPEG_PATH") or "ffmpeg",
        *argv,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(timeout):
            assert child.stderr is not None
            pending = ""
            while chunk := await child.stderr.read(4096):
                pending += chunk.decode(errors="replace")
                if value := parse_ffmpeg_progress_seconds(pending):
                    await progress(value)
                pending = pending[-128:]
            return await child.wait()
    finally:
        if child.returncode is None:
            with suppress(ProcessLookupError):
                child.kill()
            await child.wait()


class JobStore(Protocol):
    async def get(self, job_id: str) -> RenderJobStatus | None: ...
    async def put(self, job_id: str, status: RenderJobStatus) -> None: ...
    async def remove(self, job_id: str) -> None: ...


class MemoryJobStore:
    def __init__(self) -> None:
        self._jobs: dict[str, RenderJobStatus] = {}

    async def get(self, job_id: str) -> RenderJobStatus | None:
        return deepcopy(self._jobs.get(job_id))

    async def put(self, job_id: str, status: RenderJobStatus) -> None:
        self._jobs[job_id] = deepcopy(status)

    async def remove(self, job_id: str) -> None:
        self._jobs.pop(job_id, None)


def create_memory_job_store() -> MemoryJobStore:
    return MemoryJobStore()


class VideoRenderer:
    def __init__(
        self,
        bonds: BondRegistry,
        *,
        store: JobStore | None = None,
        runner: FfmpegRunner = default_ffmpeg_runner,
    ) -> None:
        self.queues = Queues(bonds)
        self.store = store if store is not None else create_memory_job_store()
        self.runner = runner
        self._running: dict[str, asyncio.Task[int]] = {}

    async def render_video(
        self, timeline: VideoTimeline, options: RenderVideoOptions
    ) -> RenderJob:
        job_id = options.get("jobId")
        if job_id is None:
            job_id = f"vrj_{uuid4().hex[:16]}"
        if not isinstance(job_id, str) or not job_id:
            raise TypeError("jobId must be a non-empty string")
        if await self.store.get(job_id):
            raise ValueError("Video render job id is already in use")
        queue = options.get("queueName", DEFAULT_VIDEO_RENDER_QUEUE)
        message: RenderJobMessage = {
            "jobId": job_id,
            "timeline": timeline,
            "options": options,
        }
        build_ffmpeg_args(message)
        await self.store.put(job_id, {"status": "queued"})
        try:
            await self.queues.send(queue, {"id": job_id, "body": message})
        except BaseException:
            await self.store.remove(job_id)
            raise
        return {"jobId": job_id, "status": "queued", "queueName": queue}

    async def get_render_status(self, job_id: str) -> RenderJobStatus:
        if not isinstance(job_id, str) or not job_id:
            raise TypeError("jobId must be a non-empty string")
        current = await self.store.get(job_id)
        if current is None:
            return {"status": "failed", "error": "Unknown jobId"}
        return current

    async def cancel_render(self, job_id: str) -> RenderJobStatus:
        current = await self.get_render_status(job_id)
        if current["status"] in _TERMINAL:
            return current
        result: RenderJobStatus = {
            **current,
            "status": "cancelled",
            "finishedAt": datetime.now(UTC),
        }
        await self.store.put(job_id, result)
        if task := self._running.get(job_id):
            task.cancel()
        return result

    async def process_render_job(self, message: RenderJobMessage) -> RenderJobStatus:
        identifier = message["jobId"]
        current = await self.store.get(identifier)
        if current is not None and current["status"] in _TERMINAL:
            return current
        if identifier in self._running and current is not None:
            return current
        started_at = datetime.now(UTC)
        await self.store.put(
            identifier, {"status": "rendering", "startedAt": started_at, "progress": 0}
        )
        destination = Path(message["options"]["outputPath"])
        staged = destination.with_name(f".{destination.name}.{uuid4()}.part")

        async def update(seconds: float) -> None:
            state = await self.store.get(identifier)
            if state and state["status"] == "rendering":
                duration = message["timeline"]["duration"] or 1
                await self.store.put(
                    identifier,
                    {**state, "progress": min(1.0, max(0.0, seconds / duration))},
                )

        async def run() -> int:
            options: RenderVideoOptions = {
                **message["options"],
                "outputPath": str(staged),
            }
            return await self.runner(
                build_ffmpeg_args({**message, "options": options}), update
            )

        task = self._running[identifier] = asyncio.create_task(run())
        status: RenderJobStatus = {"status": "failed", "startedAt": started_at}
        try:
            while not task.done():
                await asyncio.wait((task,), timeout=0.25)
                stored = await self.store.get(identifier)
                if stored and stored["status"] == "cancelled":
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    return stored
            exit_code = task.result()
            stored = await self.store.get(identifier)
            if stored and stored["status"] == "cancelled":
                return stored
            if exit_code == 0:
                staged.replace(destination)
                status = {
                    "status": "completed",
                    "progress": 1,
                    "outputUrl": str(destination),
                    "startedAt": started_at,
                }
            else:
                status["error"] = f"ffmpeg exited with code {exit_code}"
        except asyncio.CancelledError:
            stored = await self.store.get(identifier)
            if stored and stored["status"] == "cancelled":
                return stored
            raise
        except (OSError, TimeoutError, ValueError, TypeError, KeyError):
            status["error"] = (
                "Unable to render video with the configured ffmpeg and media inputs."
            )
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            self._running.pop(identifier, None)
            staged.unlink(missing_ok=True)
        status["finishedAt"] = datetime.now(UTC)
        await self.store.put(identifier, status)
        return status

    def start_worker(
        self, queue_name: str = DEFAULT_VIDEO_RENDER_QUEUE
    ) -> Callable[[], None]:
        async def handle(message: ReceivedMessage[object]) -> None:
            if isinstance(message.body, dict):
                await self.process_render_job(cast(RenderJobMessage, message.body))
            await message.ack()

        return self.queues.subscribe(queue_name, handle, {"visibilityTimeout": 610})


def create_video_render_routes(
    renderer: VideoRenderer,
    *,
    media_root: str | Path,
    output_dir: str | Path,
) -> APIRouter:
    router = APIRouter()

    @router.post("/render/video")
    async def enqueue(request: Request) -> JSONResponse:
        try:
            body = await request.json()
            if not isinstance(body, dict) or not isinstance(body.get("timeline"), dict):
                raise TypeError("Request must include a video timeline")
            timeline = cast(VideoTimeline, body["timeline"])
            raw = body.get("options", {})
            if not isinstance(raw, dict):
                raise TypeError("Video options must be an object")
            format = assert_allowed_format(raw.get("format", "mp4"))
            options: RenderVideoOptions = {
                "format": format,
                "outputPath": create_output_path(output_dir, format),
            }
            if "fps" in raw:
                options["fps"] = raw["fps"]
            if "codec" in raw:
                options["codec"] = raw["codec"]
            if "crf" in raw:
                options["crf"] = raw["crf"]
            if "resolution" in raw:
                options["resolution"] = raw["resolution"]
            for track in timeline["tracks"]:
                for clip in track["clips"]:
                    clip["source"] = await asyncio.to_thread(
                        resolve_media_source, clip["source"], media_root, "clip source"
                    )
            result = await renderer.render_video(timeline, options)
        except (TypeError, ValueError, KeyError, AttributeError) as error:
            return JSONResponse({"error": str(error)}, 400)
        return JSONResponse(result, 202)

    @router.get("/render/jobs/{job_id}")
    async def status(job_id: str) -> JSONResponse:
        result = await renderer.get_render_status(job_id)
        return JSONResponse(
            jsonable_encoder(result),
            404 if result.get("error") == "Unknown jobId" else 200,
        )

    @router.delete("/render/jobs/{job_id}")
    async def cancel(job_id: str) -> JSONResponse:
        result = await renderer.cancel_render(job_id)
        return JSONResponse(
            jsonable_encoder(result),
            404 if result.get("error") == "Unknown jobId" else 200,
        )

    return router
