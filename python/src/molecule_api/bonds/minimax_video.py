"""MiniMax hosted H3 video generation using the V2 task API."""

import base64
import math
import os
import re
from datetime import UTC, datetime
from typing import Any, Literal

import httpx

from molecule_api.ai_video_generation import (
    VideoGenerateParams,
    VideoJob,
    VideoJobState,
    VideoJobStatus,
)
from molecule_api.bonds.video_http import (
    VideoHttp,
    VideoVendorError,
    image_bytes,
    poll_path,
    rounded,
)

DEFAULT_BASE_URL = "https://api.minimax.io"
DEFAULT_MODEL = "MiniMax-H3"
DEFAULT_DURATION_SECONDS = 5
DEFAULT_RATIO = "16:9"
DEFAULT_RESOLUTION = "768P"
DEFAULT_TIMEOUT_MS = 120_000
MINIMAX_VIDEO_MODELS = (
    "MiniMax-H3",
    "MiniMax-H3-Highspeed",
    "MiniMax-H3-Lite",
    "MiniMax-H3-Max",
)
MINIMAX_VIDEO_RESOLUTIONS = ("480P", "768P", "2K")
MINIMAX_VIDEO_RATIOS = ("21:9", "16:9", "4:3", "1:1", "3:4", "9:16")
_RATIOS = tuple(
    (name, math.log(int(width) / int(height)))
    for name in MINIMAX_VIDEO_RATIOS
    for width, height in (name.split(":"),)
)
_STATES: dict[str, VideoJobState] = {
    "queued": "pending",
    "running": "processing",
    "succeeded": "completed",
    "failed": "failed",
    "cancelled": "failed",
}


class MinimaxVideoError(VideoVendorError):
    pass


def _dimensions(params: VideoGenerateParams) -> tuple[float, float] | None:
    width: float
    height: float
    if "resolution" in params:
        match = re.fullmatch(r"([0-9]+)x([0-9]+)", params["resolution"].strip())
        if not match:
            raise MinimaxVideoError("resolution must be a WxH string", 400)
        width, height = int(match[1]), int(match[2])
    elif "width" in params and "height" in params:
        width, height = params["width"], params["height"]
    else:
        return None
    if not all(math.isfinite(value) and value > 0 for value in (width, height)):
        raise MinimaxVideoError(
            "width and height must be finite positive pixel counts", 400
        )
    return width, height


def _image_url(image: bytes | str) -> str:
    if isinstance(image, str):
        image = image.strip()
        if re.match(r"^(https?://|data:)", image, re.IGNORECASE):
            return image
    try:
        data, mime = image_bytes(image)
    except ValueError as error:
        raise MinimaxVideoError(str(error), 400) from None
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def _iso(value: object) -> str | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
        return None
    try:
        return (
            datetime.fromtimestamp(value, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (OverflowError, OSError, ValueError):
        return None


class MinimaxVideo:
    name = "minimax"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_MS / 1000,
        prompt_expansion_mode: Literal["disabled", "balanced", "quality"] | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self._default_model = default_model
        self._prompt_expansion_mode = prompt_expansion_mode
        self._api = VideoHttp(
            vendor="MiniMax",
            key_variable="MINIMAX_API_KEY",
            base_variable="MINIMAX_BASE_URL",
            default_base=DEFAULT_BASE_URL,
            error=MinimaxVideoError,
            api_key=api_key,
            base_url=base_url,
            timeout=timeout,
            transport=transport,
        )

    async def generate(self, params: VideoGenerateParams) -> VideoJob:
        config = self._api.config()
        model = params.get(
            "model",
            self._default_model
            if self._default_model is not None
            else os.getenv("MINIMAX_VIDEO_MODEL") or DEFAULT_MODEL,
        )
        if model not in MINIMAX_VIDEO_MODELS:
            raise MinimaxVideoError("Unsupported MiniMax video model", 400)
        if self._prompt_expansion_mode is not None and model != "MiniMax-H3-Max":
            raise MinimaxVideoError(
                "prompt_expansion_mode requires MiniMax-H3-Max", 400
            )
        duration = rounded(
            params.get("durationSeconds", DEFAULT_DURATION_SECONDS),
            "durationSeconds",
            MinimaxVideoError,
        )
        minimum = 5 if model == "MiniMax-H3-Max" else 4
        if not minimum <= duration <= 15:
            raise MinimaxVideoError(
                f"durationSeconds must be between {minimum} and 15", 400
            )
        dimensions = _dimensions(params)
        resolution, ratio = DEFAULT_RESOLUTION, DEFAULT_RATIO
        if dimensions is not None:
            short_edge = min(dimensions)
            resolution = (
                "480P" if short_edge <= 624 else "768P" if short_edge <= 1104 else "2K"
            )
            target = math.log(dimensions[0]) - math.log(dimensions[1])
            ratio = min(_RATIOS, key=lambda item: abs(item[1] - target))[0]
        if resolution == "2K" and model != "MiniMax-H3":
            raise MinimaxVideoError("2K resolution requires MiniMax-H3", 400)
        if resolution == "480P" and model == "MiniMax-H3":
            raise MinimaxVideoError("MiniMax-H3 supports 768P or 2K", 400)
        content: list[dict[str, Any]] = [{"type": "text", "text": params["prompt"]}]
        if "image" in params:
            if model == "MiniMax-H3-Lite":
                raise MinimaxVideoError(
                    "MiniMax-H3-Lite does not support image-to-video", 400
                )
            ratio = "adaptive"
            content.append(
                {
                    "type": "image_url",
                    "image_url": {"url": _image_url(params["image"])},
                    "role": "first_frame",
                }
            )
        body: dict[str, Any] = {
            "model": model,
            "content": content,
            "duration": duration,
            "resolution": resolution,
            "ratio": ratio,
        }
        if self._prompt_expansion_mode is not None:
            body["extra"] = {"prompt_expansion_mode": self._prompt_expansion_mode}
        reply = await self._api.json(config, "POST", "/v2/video_generation", body)
        if not isinstance(task_id := reply.get("task_id"), str) or not poll_path(
            task_id
        ):
            raise MinimaxVideoError(
                "MiniMax returned an invalid or missing task id", 502
            )
        return {"id": task_id, "model": model}

    async def get_status(self, job_id: str) -> VideoJobStatus:
        config = self._api.config()
        if not (tail := poll_path(job_id)):
            raise MinimaxVideoError("Use the task id issued by MiniMax generate", 400)
        reply = await self._api.json(
            config, "GET", f"/v2/query/video_generation/{tail}"
        )
        task = reply.get("task")
        if not isinstance(task, dict) or not task.get("id"):
            raise MinimaxVideoError("MiniMax returned no video task", 502)
        raw = task.get("status")
        if not isinstance(raw, str) or raw not in _STATES:
            raise MinimaxVideoError("MiniMax returned an unrecognized task status", 502)
        state = _STATES[raw]
        result: VideoJobStatus = {"id": job_id, "status": state}
        if isinstance(model := task.get("model"), str) and model:
            result["model"] = model
        if created := _iso(task.get("created_at")):
            result["createdAt"] = created
        if state in {"completed", "failed"} and (
            completed := _iso(task.get("updated_at"))
        ):
            result["completedAt"] = completed
        if state == "completed":
            content = task.get("content")
            url = content.get("url") if isinstance(content, dict) else None
            if not isinstance(url, str) or not url:
                raise MinimaxVideoError("MiniMax succeeded without a video URL", 502)
            result["result"] = {"url": url, "mimeType": "video/mp4"}
            if isinstance(
                duration := task.get("duration"), (int, float)
            ) and not isinstance(duration, bool):
                result["result"]["durationSeconds"] = duration
        elif state == "failed":
            error = task.get("error")
            error = error if isinstance(error, dict) else {}
            message = error.get("message")
            if not isinstance(message, str):
                message = (
                    "The MiniMax video task was cancelled."
                    if raw == "cancelled"
                    else "MiniMax video generation failed."
                )
            result["error"] = {"message": message.replace(config[1], "[redacted]")}
            code = error.get("code", "cancelled" if raw == "cancelled" else None)
            if code is not None:
                result["error"]["type"] = str(code).replace(config[1], "[redacted]")
        return result
