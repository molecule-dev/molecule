"""Snapshot keyframed scenes, serialize Lottie, and schedule animation jobs."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass, field
from inspect import isawaitable
from itertools import count, pairwise
from math import floor, isfinite
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time_ns
from typing import Literal, NotRequired, Protocol, TypedDict, cast

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse, Response

from molecule_api.canvas_render import CanvasDocument, Layer, render_png
from molecule_api.command_process import run_command

type AnimationFormat = Literal["lottie", "mp4", "gif"]
type RasterFormat = Literal["mp4", "gif"]
type Easing = Literal["linear", "step", "ease-in", "ease-out", "ease-in-out"]
type JobStatus = Literal["queued", "rendering", "complete", "cancelled", "failed"]
type KeyValue = float | str
type LayerKind = Literal["rect", "ellipse", "line", "path", "text", "image", "group"]

_TRANSFORMS = frozenset({"x", "y", "rotation", "scaleX", "scaleY", "opacity"})
_BEZIER = {
    "linear": (0, 1),
    "ease-in": (0.42, 1),
    "ease-out": (0, 0.58),
    "ease-in-out": (0.42, 0.58),
}
_SHAPE_TYPES = {
    "rect": "rc",
    "ellipse": "el",
    "line": "sh",
    "path": "sh",
    "text": "tx",
    "image": "im",
    "group": "gr",
}
_HEX_COLOR = re.compile(r"#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})", re.IGNORECASE)
_TERMINAL = frozenset({"complete", "cancelled", "failed"})
_JOB_IDS = count(1)
_EASINGS = frozenset((*_BEZIER, "step"))


class Keyframe(TypedDict):
    time: float
    value: KeyValue
    easing: NotRequired[Easing]


class AnimationLayer(TypedDict):
    id: str
    kind: LayerKind
    shape: Mapping[str, object]
    tracks: NotRequired[Mapping[str, list[Keyframe]]]
    transform: NotRequired[Mapping[str, float]]
    children: NotRequired[list["AnimationLayer"]]


class AnimationDocument(TypedDict):
    width: float
    height: float
    duration: float
    fps: NotRequired[float]
    background: NotRequired[str]
    layers: list[AnimationLayer]


class Resolution(TypedDict):
    width: float
    height: float


class RenderAnimationOptions(TypedDict, total=False):
    format: AnimationFormat
    resolution: Resolution
    fps: float
    jobId: str


class RenderResult(TypedDict):
    buffer: bytes
    contentType: str
    extension: Literal["json", "mp4", "gif"]
    frameCount: int


class RenderJobSnapshot(TypedDict):
    id: str
    status: JobStatus
    format: AnimationFormat
    totalFrames: int
    framesRendered: int
    contentType: NotRequired[str]
    extension: NotRequired[Literal["json", "mp4", "gif"]]
    error: NotRequired[str]


def apply_easing(u: float, easing: Easing | None = None) -> float:
    if u <= 0 or u >= 1:
        return max(0, min(1, u))
    match easing:
        case None | "linear":
            return u
        case "step":
            return 0
        case "ease-in":
            return u * u
        case "ease-out":
            return 1 - (1 - u) ** 2
        case "ease-in-out":
            return 2 * u * u if u < 0.5 else 1 - (-2 * u + 2) ** 2 / 2
        case _:
            raise ValueError("Unknown animation easing")


def lerp(a: float, b: float, u: float) -> float:
    return a + (b - a) * u


def lerp_color(a: str, b: str, u: float) -> str:
    if not _HEX_COLOR.fullmatch(a) or not _HEX_COLOR.fullmatch(b):
        return a if u < 0.5 else b
    parsed = []
    for color in (a[1:], b[1:]):
        if len(color) == 3:
            color = "".join(value * 2 for value in color)
        parsed.append(bytes.fromhex(color.ljust(8, "f")))
    channels = bytes(floor(lerp(x, y, u) + 0.5) for x, y in zip(*parsed, strict=True))
    return "#" + (channels if len(a) == 9 or len(b) == 9 else channels[:3]).hex()


def value_at_time(track: list[Keyframe], time: float) -> KeyValue | None:
    if not track:
        return None
    if time <= track[0]["time"]:
        return track[0]["value"]
    if time >= track[-1]["time"]:
        return track[-1]["value"]
    for first, second in pairwise(track):
        if first["time"] <= time <= second["time"]:
            span = second["time"] - first["time"]
            u = (
                1.0
                if span <= 0
                else apply_easing((time - first["time"]) / span, first.get("easing"))
            )
            left, right = first["value"], second["value"]
            if isinstance(left, str) and isinstance(right, str):
                return lerp_color(left, right, u)
            if not isinstance(left, str) and not isinstance(right, str):
                return lerp(left, right, u)
            return left if u < 1 else right
    return track[-1]["value"]


def _snapshot_layer(layer: AnimationLayer, time: float) -> Layer:
    rendered = {**layer["shape"], "kind": layer["kind"]}
    rendered.update(
        {
            name: value
            for name, value in layer.get("transform", {}).items()
            if name in _TRANSFORMS
        }
    )
    for key, track in layer.get("tracks", {}).items():
        value = value_at_time(track, time)
        if value is not None:
            rendered[key.removeprefix("transform.")] = value
    if layer["kind"] == "group" and "children" in layer:
        rendered["children"] = [
            _snapshot_layer(child, time) for child in layer["children"]
        ]
    return rendered


def snapshot_at_time(doc: AnimationDocument, time: float) -> CanvasDocument:
    result: CanvasDocument = {
        "width": doc["width"],
        "height": doc["height"],
        "layers": [_snapshot_layer(layer, time) for layer in doc["layers"]],
    }
    if background := doc.get("background"):
        result["background"] = background
    return result


def _easing_to_lottie(easing: Easing | None) -> dict[str, object]:
    if easing == "step":
        return {"h": 1}
    start, end = _BEZIER[easing or "linear"]
    return {"i": {"x": [end], "y": [1]}, "o": {"x": [start], "y": [0]}}


def _numeric(value: object, default: float) -> float:
    return (
        float(value)
        if isinstance(value, (float, int)) and not isinstance(value, bool)
        else default
    )


def _scalar_track(
    track: list[Keyframe] | None, static: float, fps: float, scale: float = 1
) -> dict[str, object]:
    if not track:
        return {"a": 0, "k": static * scale}
    if len(track) == 1:
        return {"a": 0, "k": _numeric(track[0]["value"], static * scale) * scale}
    return {
        "a": 1,
        "k": [
            {
                "t": floor(frame["time"] * fps + 0.5),
                "s": [_numeric(frame["value"], 0) * scale],
                **_easing_to_lottie(frame.get("easing")),
            }
            for frame in track
        ],
    }


def _lottie_transform(layer: AnimationLayer, fps: float) -> dict[str, object]:
    transform, tracks = layer.get("transform", {}), layer.get("tracks", {})
    xs, ys = tracks.get("transform.x"), tracks.get("transform.y")
    x, y = transform.get("x", 0), transform.get("y", 0)
    position: dict[str, object] = {"a": 0, "k": [x, y, 0]}
    if xs is not None or ys is not None:
        times = sorted(
            {frame["time"] for frames in (xs or [], ys or []) for frame in frames}
        )
        positions = []
        for i, time in enumerate(times):
            x_frame = xs[min(i, len(xs) - 1)] if xs else None
            y_frame = ys[min(i, len(ys) - 1)] if ys else None
            ease = (
                xs[i] if xs and i < len(xs) else ys[i] if ys and i < len(ys) else None
            )
            positions.append(
                {
                    "t": floor(time * fps + 0.5),
                    "s": [
                        _numeric(x_frame["value"], x) if x_frame else x,
                        _numeric(y_frame["value"], y) if y_frame else y,
                        0,
                    ],
                    **_easing_to_lottie(ease.get("easing") if ease else None),
                }
            )
        position = {"a": 1, "k": positions}
    return {
        "a": {"a": 0, "k": [0, 0, 0]},
        "p": position,
        "s": _scalar_track(
            tracks.get("transform.scaleX"), transform.get("scaleX", 1), fps, 100
        ),
        "r": _scalar_track(
            tracks.get("transform.rotation"), transform.get("rotation", 0), fps
        ),
        "o": _scalar_track(
            tracks.get("transform.opacity"), transform.get("opacity", 1), fps, 100
        ),
    }


def to_lottie(
    doc: AnimationDocument, *, fps: float, width: float, height: float
) -> dict[str, object]:
    frames = max(1, floor(doc["duration"] * fps))
    layers = [
        {
            "nm": layer["id"],
            "ty": 4,
            "ind": index,
            "sr": 1,
            "ip": 0,
            "op": frames,
            "st": 0,
            "bm": 0,
            "ks": _lottie_transform(layer, fps),
            "shapes": [
                {
                    "ty": _SHAPE_TYPES[layer["kind"]],
                    "nm": layer["id"] + "-shape",
                    "kind": layer["kind"],
                    "payload": layer["shape"],
                }
            ],
        }
        for index, layer in enumerate(doc["layers"])
    ]
    return {
        "v": "5.7.6",
        "fr": fps,
        "ip": 0,
        "op": frames,
        "w": width,
        "h": height,
        "nm": "molecule-animation",
        "ddd": 0,
        "assets": [],
        "layers": layers,
    }


type CanvasRenderAdapter = Callable[[CanvasDocument, int, int], Awaitable[bytes]]


class FfmpegAdapter(Protocol):
    async def encode(
        self,
        frames: list[bytes],
        *,
        format: RasterFormat,
        fps: float,
        width: int,
        height: int,
    ) -> bytes: ...


async def canvas_adapter(doc: CanvasDocument, width: int, height: int) -> bytes:
    return await render_png(doc, {"format": "png", "width": width, "height": height})


class NativeFfmpeg:
    def __init__(self, executable: str = "ffmpeg", timeout: float = 600) -> None:
        self.executable = executable
        self.timeout = timeout

    async def encode(
        self,
        frames: list[bytes],
        *,
        format: RasterFormat,
        fps: float,
        width: int,
        height: int,
    ) -> bytes:
        if format == "mp4" and (width % 2 or height % 2):
            raise ValueError("MP4 output requires even dimensions")
        with TemporaryDirectory(prefix="molecule-animation-") as directory:
            root = Path(directory)
            for i, frame in enumerate(frames):
                await asyncio.to_thread((root / f"{i:06d}.png").write_bytes, frame)
            output = root / f"export.{format}"
            codec = (
                ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
                if format == "mp4"
                else ["-loop", "0"]
            )
            result = await run_command(
                [
                    self.executable,
                    "-nostdin",
                    "-hide_banner",
                    "-v",
                    "error",
                    "-y",
                    "-framerate",
                    str(fps),
                    "-i",
                    str(root / "%06d.png"),
                    *codec,
                    str(output),
                ],
                timeout=self.timeout,
            )
            if result.code:
                raise RuntimeError(
                    f"ffmpeg animation encoding failed (exit {result.code})"
                )
            return await asyncio.to_thread(output.read_bytes)


@dataclass
class RenderJob:
    id: str
    format: AnimationFormat
    total_frames: int
    status: JobStatus = "queued"
    frames_rendered: int = 0
    result: RenderResult | None = None
    error: str | None = None
    done: asyncio.Task[RenderResult] = field(init=False, repr=False)


class AnimationRenderer:
    def __init__(
        self,
        *,
        canvas: CanvasRenderAdapter | None = None,
        ffmpeg: FfmpegAdapter | None = None,
        concurrency: int = 1,
    ) -> None:
        if type(concurrency) is not int or concurrency < 1:
            raise ValueError("Animation renderer concurrency must be positive")
        self._canvas, self._ffmpeg = canvas, ffmpeg
        self._capacity = concurrency
        self._workers = asyncio.Semaphore(concurrency)
        self._active: set[str] = set()
        self._jobs: dict[str, RenderJob] = {}

    def render_animation(
        self, doc: AnimationDocument, options: RenderAnimationOptions | None = None
    ) -> RenderJob:
        options = options or {}
        fps = options.get("fps", doc.get("fps", 30))
        size = options.get(
            "resolution", {"width": doc["width"], "height": doc["height"]}
        )
        width, height, duration = size["width"], size["height"], doc["duration"]
        if not _number(doc["width"]) or not _number(doc["height"]):
            raise ValueError(
                "renderAnimation: doc.width and doc.height must be numbers"
            )
        if not _number(duration) or duration <= 0:
            raise ValueError("renderAnimation: doc.duration must be a positive number")
        if _number(fps) and fps <= 0:
            raise ValueError("renderAnimation: fps must be > 0")
        if not all(
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and isfinite(value)
            and value > 0
            for value in (fps, width, height, duration)
        ):
            raise ValueError(
                "Animation duration, dimensions and fps must be positive finite numbers"
            )
        fmt = options.get("format", "lottie")
        if fmt not in ("lottie", "mp4", "gif"):
            raise ValueError("Animation format must be lottie, mp4 or gif")
        frames = duration * fps
        if not isfinite(frames):
            raise ValueError("Animation frame count must be finite")
        count = max(1, floor(frames))
        if fmt != "lottie" and (
            int(width) != width or int(height) != height or count > 10_000
        ):
            raise ValueError(
                "Raster animation requires integral dimensions and at most 10,000 frames"
            )
        job_id = options.get("jobId")
        if job_id is None:
            job_id = f"anim-{time_ns() // 1_000_000}-{next(_JOB_IDS) % 1_000_000}"
        if job_id in self._jobs:
            raise ValueError("An animation job already uses that id")
        job = RenderJob(job_id, fmt, count)
        if len(self._active) < self._capacity and not any(
            pending.status == "queued" for pending in self._jobs.values()
        ):
            self._active.add(job_id)
            job.status = "rendering"
        job.done = asyncio.create_task(
            self._run(job, deepcopy(doc), fps, width, height)
        )
        job.done.add_done_callback(lambda task: self._finished(job_id, task))
        self._jobs[job_id] = job
        return job

    async def _run(
        self,
        job: RenderJob,
        doc: AnimationDocument,
        fps: float,
        width: float,
        height: float,
    ) -> RenderResult:
        try:
            async with self._workers:
                self._active.add(job.id)
                job.status = "rendering"
                if job.format == "lottie":
                    payload = to_lottie(doc, fps=fps, width=width, height=height)
                    result: RenderResult = {
                        "buffer": json.dumps(
                            payload, ensure_ascii=False, separators=(",", ":")
                        ).encode(),
                        "contentType": "application/json",
                        "extension": "json",
                        "frameCount": job.total_frames,
                    }
                else:
                    canvas, ffmpeg = self._canvas, self._ffmpeg
                    if canvas is None:
                        raise RuntimeError(
                            "Canvas adapter required for mp4/gif formats"
                        )
                    if ffmpeg is None:
                        raise RuntimeError(
                            "Ffmpeg adapter required for mp4/gif formats"
                        )
                    frames = []
                    for i in range(job.total_frames):
                        frames.append(
                            await canvas(
                                snapshot_at_time(doc, i / fps), int(width), int(height)
                            )
                        )
                        job.frames_rendered += 1
                    result = {
                        "buffer": await ffmpeg.encode(
                            frames,
                            format=job.format,
                            fps=fps,
                            width=int(width),
                            height=int(height),
                        ),
                        "contentType": "video/mp4"
                        if job.format == "mp4"
                        else "image/gif",
                        "extension": job.format,
                        "frameCount": len(frames),
                    }
                job.result, job.status = result, "complete"
                job.frames_rendered = job.total_frames
                return result
        except asyncio.CancelledError:
            job.status = "cancelled"
            raise
        except Exception as error:
            job.error, job.status = str(error), "failed"
            raise

    def _finished(self, job_id: str, task: asyncio.Task[RenderResult]) -> None:
        self._active.discard(job_id)
        if not task.cancelled():
            task.exception()

    def get_render_status(self, job_id: str) -> RenderJobSnapshot | None:
        job = self._jobs.get(job_id)
        if job is None:
            return None
        snapshot: RenderJobSnapshot = {
            "id": job.id,
            "status": job.status,
            "format": job.format,
            "totalFrames": job.total_frames,
            "framesRendered": job.frames_rendered,
        }
        if job.result is not None:
            snapshot["contentType"], snapshot["extension"] = (
                job.result["contentType"],
                job.result["extension"],
            )
        if job.error is not None:
            snapshot["error"] = job.error
        return snapshot

    def cancel_render(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if job is None or job.status in _TERMINAL:
            return False
        job.status = "cancelled"
        job.done.cancel()
        return True

    def get_result(self, job_id: str) -> RenderResult | None:
        job = self._jobs.get(job_id)
        return job.result if job else None


_default_renderer: AnimationRenderer | None = None


def create_animation_renderer(
    *,
    canvas: CanvasRenderAdapter | None = None,
    ffmpeg: FfmpegAdapter | None = None,
    concurrency: int = 1,
) -> AnimationRenderer:
    """Create an isolated animation queue."""
    return AnimationRenderer(canvas=canvas, ffmpeg=ffmpeg, concurrency=concurrency)


def configure_animation_renderer(
    *,
    canvas: CanvasRenderAdapter | None = None,
    ffmpeg: FfmpegAdapter | None = None,
    concurrency: int = 1,
) -> AnimationRenderer:
    """Replace the default queue while allowing existing jobs to finish."""
    global _default_renderer
    _default_renderer = create_animation_renderer(
        canvas=canvas, ffmpeg=ffmpeg, concurrency=concurrency
    )
    return _default_renderer


def _queue() -> AnimationRenderer:
    return (
        _default_renderer
        if _default_renderer is not None
        else configure_animation_renderer()
    )


def render_animation(
    doc: AnimationDocument, options: RenderAnimationOptions | None = None
) -> RenderJob:
    """Submit to the default animation queue."""
    return _queue().render_animation(doc, options)


def get_render_status(job_id: str) -> RenderJobSnapshot | None:
    """Read the default queue's status without including the render buffer."""
    return _queue().get_render_status(job_id)


def cancel_render(job_id: str) -> bool:
    """Cancel an unfinished render on the default queue."""
    return _queue().cancel_render(job_id)


type AnimationValidator = Callable[
    [AnimationDocument, RenderAnimationOptions], None | Awaitable[None]
]


def _number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and isfinite(value)
    )


def _layer(value: object, depth: int = 0) -> bool:
    if depth >= 64 or not isinstance(value, dict):
        return False
    if (
        not isinstance(value.get("id"), str)
        or not isinstance(value.get("shape"), dict)
        or not isinstance(value.get("kind"), str)
        or value["kind"] not in _SHAPE_TYPES
    ):
        return False
    children, transform, tracks = (
        value.get("children", []),
        value.get("transform", {}),
        value.get("tracks", {}),
    )
    return (
        isinstance(children, list)
        and all(_layer(child, depth + 1) for child in children)
        and isinstance(transform, dict)
        and all(_number(transform[key]) for key in _TRANSFORMS & transform.keys())
        and isinstance(tracks, dict)
        and all(
            isinstance(track, list)
            and all(
                isinstance(frame, dict)
                and _number(frame.get("time"))
                and (isinstance(frame.get("value"), str) or _number(frame.get("value")))
                and (
                    "easing" not in frame
                    or (
                        isinstance(frame["easing"], str) and frame["easing"] in _EASINGS
                    )
                )
                for frame in track
            )
            for track in tracks.values()
        )
    )


def _parse_body(body: object) -> tuple[AnimationDocument, RenderAnimationOptions]:
    if not isinstance(body, (dict, list)):
        raise TypeError("Request body must be a JSON object")
    selected = body.get("doc") if isinstance(body, dict) else None
    if selected is None and isinstance(body, dict):
        selected = body.get("document")
    if not isinstance(selected, (dict, list)):
        raise TypeError("Request body must contain `doc` (the animation document)")
    if not isinstance(selected, dict) or not isinstance(selected.get("layers"), list):
        raise TypeError("doc.layers must be an array")
    if not all(
        isinstance(selected.get(key), (float, int))
        and not isinstance(selected[key], bool)
        for key in ("width", "height")
    ):
        raise ValueError("doc.width and doc.height must be numbers")
    duration = selected.get("duration")
    if (
        not isinstance(duration, (float, int))
        or isinstance(duration, bool)
        or duration <= 0
    ):
        raise ValueError("doc.duration must be a positive number")
    raw = body.get("options") if isinstance(body, dict) else None
    options = raw if isinstance(raw, dict) else {}
    if "format" in options and options["format"] not in ("lottie", "mp4", "gif"):
        raise ValueError("options.format must be one of: lottie, mp4, gif")
    if (
        not all(_number(selected[key]) for key in ("width", "height", "duration"))
        or ("fps" in selected and not _number(selected["fps"]))
        or ("background" in selected and not isinstance(selected["background"], str))
    ):
        raise ValueError("doc has invalid dimensions, duration, fps or background")
    if not all(_layer(layer) for layer in selected["layers"]):
        raise ValueError("doc.layers contains a malformed animation layer")
    size = options.get("resolution")
    if (
        ("fps" in options and not _number(options["fps"]))
        or ("jobId" in options and not isinstance(options["jobId"], str))
        or (
            "resolution" in options
            and (
                not isinstance(size, dict)
                or not all(_number(size.get(key)) for key in ("width", "height"))
            )
        )
    ):
        raise ValueError("options has an invalid resolution, fps or jobId")
    return cast(AnimationDocument, selected), cast(RenderAnimationOptions, options)


def create_animation_routes(
    renderer: AnimationRenderer | None = None,
    *,
    validate: AnimationValidator | None = None,
) -> APIRouter:
    router = APIRouter()

    @router.post("/animation/render")
    async def render(request: Request) -> JSONResponse:
        try:
            doc, options = _parse_body(await request.json())
        except json.JSONDecodeError:
            return JSONResponse({"error": "Request body must be a JSON object"}, 400)
        except (TypeError, ValueError, OverflowError, RecursionError) as error:
            return JSONResponse({"error": str(error)}, 400)
        if validate is not None:
            try:
                result = validate(doc, options)
                if isawaitable(result):
                    await result
            except Exception as error:  # noqa: BLE001 - The validator can raise arbitrary errors.
                return JSONResponse({"error": str(error)}, 400)
        try:
            job = (renderer or _queue()).render_animation(doc, options)
        except (KeyError, TypeError, ValueError, OverflowError) as error:
            return JSONResponse({"error": str(error)}, 400)
        return JSONResponse(
            {
                "id": job.id,
                "status": job.status,
                "format": job.format,
                "totalFrames": job.total_frames,
            },
            202,
        )

    @router.get("/animation/render/{job_id}")
    async def status(job_id: str, request: Request) -> Response:
        queue = renderer or _queue()
        snapshot = queue.get_render_status(job_id)
        result = (
            queue.get_result(job_id)
            if request.query_params.get("download") == "1"
            else None
        )
        if result:
            filename = (
                job_id if re.fullmatch(r"[a-zA-Z0-9_.-]+", job_id) else "animation"
            )
            return Response(
                result["buffer"],
                media_type=result["contentType"],
                headers={
                    "Content-Disposition": f'attachment; filename="{filename}.{result["extension"]}"'
                },
            )
        return JSONResponse(
            snapshot if snapshot else {"error": "Job not found"},
            200 if snapshot else 404,
        )

    @router.delete("/animation/render/{job_id}")
    async def cancel(job_id: str) -> JSONResponse:
        queue = renderer or _queue()
        if queue.get_render_status(job_id) is None:
            return JSONResponse({"error": "Job not found"}, 404)
        if not queue.cancel_render(job_id):
            return JSONResponse({"error": "Job already finished"}, 409)
        return JSONResponse({"id": job_id, "status": "cancelled"})

    return router
