"""Compile multitrack audio sessions and render them through the app's queue."""

import asyncio
import os
import re
from collections.abc import Awaitable, Callable
from copy import deepcopy
from datetime import UTC, datetime
from inspect import isawaitable
from math import floor, isfinite
from pathlib import Path
from tempfile import gettempdir
from typing import Literal, NotRequired, Protocol, TypedDict, cast
from uuid import uuid4

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

from molecule_api.bond import BondRegistry
from molecule_api.command_process import run_command
from molecule_api.media_paths import (
    create_output_path,
    resolve_media_source,
    safe_media_path,
)
from molecule_api.queue import Queues, ReceivedMessage

type AudioRenderFormat = Literal["wav", "mp3", "flac"]
type AudioRenderJobStatus = Literal[
    "queued", "processing", "completed", "failed", "cancelled"
]
DEFAULT_AUDIO_RENDER_QUEUE = "audio-render"
_CODECS = {"wav": "pcm_s16le", "mp3": "libmp3lame", "flac": "flac"}
_TERMINAL = frozenset({"completed", "failed", "cancelled"})
_SAFE_ID = re.compile(r"[a-zA-Z0-9_-]{1,64}")
_FILTER_VALUE = re.compile(r"[a-zA-Z0-9._+-]+")
_FORMAT_PROTOCOLS = "file,http,https,tcp,tls,crypto"


class AudioClip(TypedDict):
    id: NotRequired[str]
    audioUrl: str
    startTime: float
    duration: float
    sourceOffset: NotRequired[float]


class AudioEffect(TypedDict):
    kind: str
    params: NotRequired[dict[str, str | float]]


class AudioChannel(TypedDict):
    id: str
    clips: list[AudioClip]
    label: NotRequired[str]
    volume: NotRequired[float]
    pan: NotRequired[float]
    muted: NotRequired[bool]
    effects: NotRequired[list[AudioEffect]]


class AudioSession(TypedDict):
    channels: list[AudioChannel]
    duration: float
    masterVolume: NotRequired[float]


class AudioRenderOptions(TypedDict, total=False):
    format: AudioRenderFormat
    sampleRate: int
    channels: int
    bitrate: str
    outputPath: str
    queueName: str
    allowRemoteSources: bool


class FfmpegCommand(TypedDict):
    args: list[str]
    filterGraph: str
    outputStreamLabel: str


class AudioRenderJobPayload(TypedDict):
    jobId: str
    session: AudioSession
    options: AudioRenderOptions
    outputPath: str
    format: AudioRenderFormat


class RenderJob(TypedDict):
    id: str
    status: AudioRenderJobStatus
    queueName: str
    outputPath: str
    format: AudioRenderFormat
    session: AudioSession
    options: AudioRenderOptions
    enqueuedAt: datetime
    startedAt: NotRequired[datetime]
    finishedAt: NotRequired[datetime]
    error: NotRequired[str]


class ProcessAudioRenderJobResult(TypedDict):
    jobId: str
    status: AudioRenderJobStatus
    ffmpegArgs: list[str]
    exitCode: NotRequired[int]
    error: NotRequired[str]
    outputPath: NotRequired[str]


def assert_allowed_audio_format(value: object) -> AudioRenderFormat:
    if not isinstance(value, str) or value not in _CODECS:
        raise ValueError("options.format must be one of: wav, mp3, flac")
    return cast(AudioRenderFormat, value)


def sanitize_audio_path(value: object, label: str) -> str:
    return safe_media_path(value, label)


def assert_safe_channel_id(value: object) -> str:
    if not isinstance(value, str) or not _SAFE_ID.fullmatch(value):
        raise ValueError(
            "Audio channel id must contain 1–64 letters, digits, underscores or hyphens"
        )
    return value


def _filter_value(value: object) -> str:
    if isinstance(value, str) and _FILTER_VALUE.fullmatch(value):
        return value
    if (
        isinstance(value, (float, int))
        and not isinstance(value, bool)
        and isfinite(value)
    ):
        return str(int(value)) if value == int(value) else str(value)
    raise ValueError("Invalid audio filter value")


def _finite_nonnegative(value: object, label: str) -> None:
    if (
        not isinstance(value, (float, int))
        or isinstance(value, bool)
        or not 0 <= value < float("inf")
    ):
        raise ValueError(f"{label} must be finite and nonnegative")


def _validate_session(session: AudioSession) -> None:
    if not isinstance(session, dict) or not isinstance(session.get("channels"), list):
        raise TypeError("session.channels must be an array")
    _finite_nonnegative(session.get("duration"), "session.duration")
    identifiers = set()
    for channel in session["channels"]:
        if not isinstance(channel, dict) or not isinstance(channel.get("clips"), list):
            raise TypeError("Audio channel clips must be an array")
        identifier = assert_safe_channel_id(channel.get("id"))
        if identifier in identifiers:
            raise ValueError("Audio channel ids must be unique")
        identifiers.add(identifier)
        for clip in channel["clips"]:
            if not isinstance(clip, dict):
                raise TypeError("Audio clips must be objects")
            sanitize_audio_path(clip.get("audioUrl"), "clip.audioUrl")
            _finite_nonnegative(clip.get("startTime"), "clip.startTime")
            _finite_nonnegative(clip.get("duration"), "clip.duration")
            _finite_nonnegative(clip.get("sourceOffset", 0), "clip.sourceOffset")


def _effect(effect: AudioEffect) -> str | None:
    params = effect.get("params", {})
    kind = effect["kind"]
    if kind == "gain":
        gain = params.get("gain", params.get("value"))
        return f"volume={_filter_value(gain)}" if gain is not None else None
    if kind in ("lowpass", "highpass"):
        return (
            f"{kind}=f={_filter_value(params.get('frequency', params.get('f', 1000)))}"
        )
    if kind == "reverb":
        return f"aecho=0.8:0.9:{_filter_value(params.get('delays', '60'))}:{_filter_value(params.get('decays', '0.4'))}"
    return None


def _mix(labels: list[str], output: str) -> str:
    sources = "".join(f"[{name}]" for name in labels)
    if len(labels) == 1:
        return f"{sources}anull[{output}]"
    return f"{sources}amix=inputs={len(labels)}:duration=longest:dropout_transition=0[{output}]"


def _channel_filters(channel: AudioChannel, start_index: int) -> tuple[list[str], str]:
    identifier = channel["id"]
    graph, labels = [], []
    for index, clip in enumerate(channel["clips"]):
        label = f"c{identifier}_{index}"
        sequence = []
        if offset := clip.get("sourceOffset", 0):
            sequence.append(f"atrim=start={_filter_value(offset)}")
        sequence.extend(
            (
                f"atrim=duration={_filter_value(clip['duration'])}",
                "asetpts=PTS-STARTPTS",
            )
        )
        if delay := floor(clip["startTime"] * 1000 + 0.5):
            sequence.append(f"adelay={delay}|{delay}")
        graph.append(f"[{start_index + index}:a]{','.join(sequence)}[{label}]")
        labels.append(label)
    output = f"ch{identifier}_mixed"
    graph.append(_mix(labels, output))
    post = []
    if (volume := channel.get("volume", 1)) != 1:
        post.append(f"volume={_filter_value(volume)}")
    if pan := channel.get("pan", 0):
        _filter_value(pan)
        post.append(
            f"pan=stereo|c0={max(0, 1 - pan):.4f}*c0|c1={max(0, 1 + pan):.4f}*c1"
        )
    post.extend(
        value
        for effect in channel.get("effects", [])
        if (value := _effect(effect)) is not None
    )
    if post:
        final = f"ch{identifier}_out"
        graph.append(f"[{output}]{','.join(post)}[{final}]")
        output = final
    return graph, output


def build_ffmpeg_args(
    session: AudioSession, options: AudioRenderOptions, output_path: str
) -> FfmpegCommand:
    _validate_session(session)
    fmt = assert_allowed_audio_format(options.get("format", "mp3"))
    sample_rate, channels = (
        options.get("sampleRate", 44_100),
        options.get("channels", 2),
    )
    if (
        type(sample_rate) is not int
        or sample_rate <= 0
        or type(channels) is not int
        or channels <= 0
    ):
        raise ValueError("Audio sampleRate and channels must be positive integers")
    protocols = (
        _FORMAT_PROTOCOLS if options.get("allowRemoteSources") is True else "file"
    )
    argv = ["-nostdin", "-y", "-hide_banner", "-loglevel", "error"]
    graph, labels = [], []
    start_index = 0
    for channel in session["channels"]:
        if channel.get("muted") or not channel["clips"]:
            continue
        for clip in channel["clips"]:
            argv.extend(("-protocol_whitelist", protocols, "-i", clip["audioUrl"]))
        fragments, label = _channel_filters(channel, start_index)
        graph.extend(fragments)
        labels.append(label)
        start_index += len(channel["clips"])
    if not labels:
        layout = "mono" if channels == 1 else "stereo"
        argv.extend(
            (
                "-f",
                "lavfi",
                "-t",
                _filter_value(session["duration"]),
                "-i",
                f"anullsrc=channel_layout={layout}:sample_rate={sample_rate}",
            )
        )
        graph.append("[0:a]anull[silent]")
        output = "silent"
    elif len(labels) == 1:
        output = labels[0]
    else:
        output = "mix"
        graph.append(_mix(labels, output))
    if (volume := session.get("masterVolume", 1)) != 1:
        graph.append(f"[{output}]volume={_filter_value(volume)}[{output}_master]")
        output += "_master"
    filter_graph = ";".join(graph)
    argv.extend(
        (
            "-filter_complex",
            filter_graph,
            "-map",
            f"[{output}]",
            "-ar",
            str(sample_rate),
            "-ac",
            str(channels),
            "-c:a",
            _CODECS[fmt],
            "-f",
            fmt,
        )
    )
    if fmt == "mp3" and (bitrate := options.get("bitrate", "192k")):
        argv.extend(("-b:a", _filter_value(bitrate)))
    argv.append(sanitize_audio_path(output_path, "outputPath"))
    return {"args": argv, "filterGraph": filter_graph, "outputStreamLabel": output}


class AudioJobStore(Protocol):
    def get(self, job_id: str) -> RenderJob | None: ...
    def put(self, job: RenderJob) -> None: ...
    def remove(self, job_id: str) -> None: ...


class InMemoryAudioJobStore:
    def __init__(self) -> None:
        self._jobs: dict[str, RenderJob] = {}

    def get(self, job_id: str) -> RenderJob | None:
        return deepcopy(self._jobs.get(job_id))

    def put(self, job: RenderJob) -> None:
        self._jobs[job["id"]] = deepcopy(job)

    def remove(self, job_id: str) -> None:
        self._jobs.pop(job_id, None)

    def list_job_ids(self) -> list[str]:
        return list(self._jobs)

    def reset(self) -> None:
        self._jobs.clear()


def create_in_memory_audio_job_store() -> InMemoryAudioJobStore:
    return InMemoryAudioJobStore()


def resolve_ffmpeg_path(explicit: str | None = None) -> str:
    return explicit or os.getenv("FFMPEG_PATH") or "ffmpeg"


class AudioRenderer:
    def __init__(self, bonds: BondRegistry, store: AudioJobStore | None = None) -> None:
        self._queues = Queues(bonds)
        self._store = store if store is not None else create_in_memory_audio_job_store()
        self._working: set[str] = set()

    async def render_audio(
        self, session: AudioSession, options: AudioRenderOptions | None = None
    ) -> RenderJob:
        options = {**options} if options else {}
        fmt = assert_allowed_audio_format(options.get("format", "mp3"))
        output = options.get("outputPath") or create_output_path(gettempdir(), fmt)
        queue_name = options.get("queueName", DEFAULT_AUDIO_RENDER_QUEUE)
        job_id = str(uuid4())
        resolved: AudioRenderOptions = {
            "format": fmt,
            "sampleRate": options.get("sampleRate", 44_100),
            "channels": options.get("channels", 2),
        }
        if "bitrate" in options or fmt == "mp3":
            resolved["bitrate"] = options.get("bitrate", "192k")
        build_ffmpeg_args(session, {**options, **resolved}, output)
        job: RenderJob = {
            "id": job_id,
            "status": "queued",
            "queueName": queue_name,
            "outputPath": output,
            "format": fmt,
            "session": session,
            "options": resolved,
            "enqueuedAt": datetime.now(UTC),
        }
        payload: AudioRenderJobPayload = {
            "jobId": job_id,
            "session": session,
            "options": {**options, **resolved},
            "outputPath": output,
            "format": fmt,
        }
        self._store.put(job)
        try:
            await self._queues.send(queue_name, {"id": job_id, "body": payload})
        except BaseException:
            self._store.remove(job_id)
            raise
        return job

    def get_render_status(self, job_id: str) -> RenderJob | None:
        return self._store.get(job_id)

    def cancel_render(self, job_id: str) -> bool:
        job = self._store.get(job_id)
        if job is None or job["status"] in _TERMINAL:
            return False
        self._store.put({**job, "status": "cancelled", "finishedAt": datetime.now(UTC)})
        return True

    async def process_audio_render_job(
        self,
        payload: AudioRenderJobPayload,
        *,
        ffmpeg_path: str | None = None,
        timeout_ms: float = 600_000,
    ) -> ProcessAudioRenderJobResult:
        job_id = payload["jobId"]
        options: AudioRenderOptions = {
            **payload["options"],
            "format": payload["format"],
        }
        output = Path(payload["outputPath"])
        staged = output.with_name(f".{output.name}.{uuid4()}.part")
        command = build_ffmpeg_args(payload["session"], options, str(staged))
        result: ProcessAudioRenderJobResult = {
            "jobId": job_id,
            "status": "processing",
            "ffmpegArgs": command["args"],
        }
        current = self._store.get(job_id)
        if current and current["status"] in _TERMINAL:
            result["status"] = current["status"]
            return result
        if job_id in self._working:
            raise RuntimeError("This render job is already being processed")
        self._working.add(job_id)
        try:
            if current is not None:
                self._store.put(
                    {**current, "status": "processing", "startedAt": datetime.now(UTC)}
                )
            try:
                completed = await run_command(
                    [resolve_ffmpeg_path(ffmpeg_path), *command["args"]],
                    timeout=timeout_ms / 1000,
                )
                result["exitCode"] = completed.code
                if completed.code != 0:
                    result["error"] = f"ffmpeg exited with code {completed.code}"
            except TimeoutError:
                result["error"] = f"ffmpeg timed out after {timeout_ms:g}ms"
            except OSError:
                result["error"] = (
                    "Unable to run ffmpeg. Check FFMPEG_PATH and executable permissions."
                )
            current = self._store.get(job_id)
            if current and current["status"] == "cancelled":
                result["status"] = "cancelled"
                result.pop("error", None)
                return result
            if "error" not in result:
                try:
                    staged.replace(output)
                except OSError:
                    result["error"] = "Unable to publish the rendered audio file."
            result["status"] = "failed" if "error" in result else "completed"
            if result["status"] == "completed":
                result["outputPath"] = str(output)
            if current is not None:
                current["status"] = result["status"]
                current["finishedAt"] = datetime.now(UTC)
                if "error" in result:
                    current["error"] = result["error"]
                self._store.put(current)
            return result
        finally:
            self._working.discard(job_id)
            staged.unlink(missing_ok=True)

    def start_audio_render_worker(
        self,
        *,
        queue_name: str = DEFAULT_AUDIO_RENDER_QUEUE,
        ffmpeg_path: str | None = None,
        timeout_ms: float = 600_000,
        on_job_complete: Callable[[ProcessAudioRenderJobResult], None | Awaitable[None]]
        | None = None,
    ) -> Callable[[], None]:
        async def handle(message: ReceivedMessage[object]) -> None:
            body = message.body
            if not isinstance(body, dict):
                await message.ack()
                return
            payload = cast(
                AudioRenderJobPayload,
                {**body, "jobId": body.get("jobId") or message.id},
            )
            try:
                result = await self.process_audio_render_job(
                    payload, ffmpeg_path=ffmpeg_path, timeout_ms=timeout_ms
                )
            except (KeyError, TypeError, ValueError, OverflowError):
                result = {
                    "jobId": payload["jobId"],
                    "status": "failed",
                    "ffmpegArgs": [],
                    "error": "Invalid audio rendering message.",
                }
                current = self._store.get(payload["jobId"])
                if current and current["status"] not in _TERMINAL:
                    self._store.put(
                        {
                            **current,
                            "status": "failed",
                            "finishedAt": datetime.now(UTC),
                            "error": result["error"],
                        }
                    )
            await message.ack()
            if on_job_complete is not None:
                callback = on_job_complete(result)
                if isawaitable(callback):
                    await callback

        return self._queues.subscribe(
            queue_name, handle, {"visibilityTimeout": timeout_ms / 1000 + 10}
        )


def _public_job(job: RenderJob) -> dict[str, object]:
    public = {name: value for name, value in job.items() if name != "session"}
    for name, value in public.items():
        if isinstance(value, datetime):
            public[name] = value.isoformat(timespec="milliseconds").replace(
                "+00:00", "Z"
            )
    return public


def create_audio_render_routes(
    renderer: AudioRenderer,
    *,
    media_root: str | Path,
    output_dir: str | Path,
    validate: Callable[[AudioSession, AudioRenderOptions], None | Awaitable[None]]
    | None = None,
) -> APIRouter:
    router = APIRouter()

    @router.post("/render/audio")
    async def enqueue(request: Request) -> JSONResponse:
        try:
            body = await request.json()
            if not isinstance(body, dict) or not isinstance(body.get("session"), dict):
                raise TypeError("Request must include an audio session")
            session = cast(AudioSession, body["session"])
            _validate_session(session)
            client = body.get("options", {})
            if not isinstance(client, dict):
                raise TypeError("options must be an object")
            fmt = assert_allowed_audio_format(client.get("format", "mp3"))
            options: AudioRenderOptions = {
                "format": fmt,
                "outputPath": create_output_path(output_dir, fmt),
            }
            if "sampleRate" in client:
                options["sampleRate"] = client["sampleRate"]
            if "channels" in client:
                options["channels"] = client["channels"]
            if "bitrate" in client:
                options["bitrate"] = client["bitrate"]
            for channel in session["channels"]:
                for clip in channel["clips"]:
                    clip["audioUrl"] = await asyncio.to_thread(
                        resolve_media_source,
                        clip["audioUrl"],
                        media_root,
                        "clip.audioUrl",
                    )
            if validate:
                result = validate(session, options)
                if isawaitable(result):
                    await result
            job = await renderer.render_audio(session, options)
        except (ValueError, TypeError, KeyError, OverflowError) as error:
            return JSONResponse({"error": str(error)}, 400)
        return JSONResponse(_public_job(job), 202)

    @router.get("/render/jobs/{job_id}")
    async def status(job_id: str) -> JSONResponse:
        job = renderer.get_render_status(job_id)
        return JSONResponse(
            _public_job(job) if job else {"error": "Job not found"},
            200 if job else 404,
        )

    @router.delete("/render/jobs/{job_id}")
    async def cancel(job_id: str) -> JSONResponse:
        current = renderer.get_render_status(job_id)
        if current is None:
            return JSONResponse({"error": "Job not found"}, 404)
        if not renderer.cancel_render(job_id):
            return JSONResponse({"error": f"Job already {current['status']}"}, 409)
        job = renderer.get_render_status(job_id)
        return JSONResponse(
            _public_job(job) if job else {"id": job_id, "status": "cancelled"}
        )

    return router
