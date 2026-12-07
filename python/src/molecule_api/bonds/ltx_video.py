"""LTX hosted video generation using the asynchronous V2 API."""

import os
import re
from typing import Any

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
    http_url,
    image_bytes,
    poll_path,
    rounded,
)

DEFAULT_BASE_URL = "https://api.ltx.io"
DEFAULT_MODEL = "ltx-2-5-fast"
DEFAULT_RESOLUTION = "1280x720"
DEFAULT_TIMEOUT_MS = 120_000
LTX_MODELS = ("ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro")
LTX_CAMERA_MOTIONS = (
    "dolly_in",
    "dolly_out",
    "dolly_left",
    "dolly_right",
    "jib_up",
    "jib_down",
    "static",
    "focus_shift",
)
_ENDPOINTS = ("text-to-video", "image-to-video")
_STATES: dict[str, VideoJobState] = {
    "pending": "pending",
    "processing": "processing",
    "completed": "completed",
    "failed": "failed",
}


class LtxVideoError(VideoVendorError):
    pass


class LtxVideo:
    name = "ltx"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_MS / 1000,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._default_model = default_model
        self._api = VideoHttp(
            vendor="LTX",
            key_variable="LTXV_API_KEY",
            base_variable="LTX_BASE_URL",
            default_base=DEFAULT_BASE_URL,
            error=LtxVideoError,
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
            else os.getenv("LTX_MODEL") or DEFAULT_MODEL,
        )
        if model not in LTX_MODELS:
            raise LtxVideoError("Unsupported LTX model", 400)
        duration = None
        if "durationSeconds" in params:
            duration = max(
                1, rounded(params["durationSeconds"], "durationSeconds", LtxVideoError)
            )
        elif model.startswith("ltx-2-3"):
            raise LtxVideoError("durationSeconds is required for LTX 2.3 models", 400)
        resolution = params.get("resolution", DEFAULT_RESOLUTION)
        if "resolution" not in params and "width" in params and "height" in params:
            resolution = f"{params['width']:g}x{params['height']:g}"
        if not re.fullmatch(r"[0-9]+x[0-9]+", resolution):
            raise LtxVideoError("resolution must be a WxH string", 400)
        body: dict[str, Any] = {
            "prompt": params["prompt"],
            "model": model,
            "duration": duration,
            "resolution": resolution,
        }
        if "fps" in params:
            body["fps"] = rounded(params["fps"], "fps", LtxVideoError)
        if "generateAudio" in params:
            body["generate_audio"] = params["generateAudio"]
        if "cameraMotion" in params:
            if params["cameraMotion"] not in LTX_CAMERA_MOTIONS:
                raise LtxVideoError("Unsupported LTX camera motion", 400)
            body["camera_motion"] = params["cameraMotion"]
        endpoint = "text-to-video"
        if "image" in params:
            endpoint = "image-to-video"
            body["image_uri"] = await self._image_uri(params["image"], config)
        reply = await self._api.json(config, "POST", f"/v2/{endpoint}", body)
        if not poll_path(reply.get("id")):
            raise LtxVideoError("LTX returned an invalid or missing job id", 502)
        job: VideoJob = {"id": f"ltx/{endpoint}/{model}/{reply['id']}", "model": model}
        if isinstance(created := reply.get("created_at"), str) and created:
            job["createdAt"] = created
        return job

    async def _image_uri(self, image: bytes | str, config: tuple[str, str]) -> str:
        if isinstance(image, str) and re.match(
            r"^(https?://|ltx:)", image.strip(), re.IGNORECASE
        ):
            return image.strip()
        try:
            data, mime = image_bytes(image)
        except ValueError as error:
            raise LtxVideoError(str(error), 400) from None
        ticket = await self._api.json(config, "POST", "/v1/upload")
        upload_url, storage_uri = ticket.get("upload_url"), ticket.get("storage_uri")
        if (
            not isinstance(upload_url, str)
            or not http_url(upload_url)
            or not isinstance(storage_uri, str)
            or not storage_uri
        ):
            raise LtxVideoError("LTX returned an invalid upload ticket", 502)
        headers = {"Content-Type": mime}
        if isinstance(required := ticket.get("required_headers"), dict):
            headers.update(
                {
                    key: value
                    for key, value in required.items()
                    if key.lower()
                    not in {"authorization", "cookie", "content-type", "host"}
                    and isinstance(value, str)
                }
            )
        response = await self._api.request("PUT", upload_url, headers, content=data)
        if not response.is_success:
            raise LtxVideoError(
                f"LTX file upload returned HTTP {response.status_code}",
                response.status_code,
            )
        return storage_uri

    async def get_status(self, job_id: str) -> VideoJobStatus:
        config = self._api.config()
        parts = job_id.split("/", 3)
        if (
            len(parts) != 4
            or parts[0] != "ltx"
            or parts[1] not in _ENDPOINTS
            or parts[2] not in LTX_MODELS
        ):
            raise LtxVideoError("Use the job id issued by LTX generate", 400)
        _, endpoint, model, job = parts
        if not (tail := poll_path(job)):
            raise LtxVideoError("Invalid LTX job id", 400)
        reply = await self._api.json(config, "GET", f"/v2/{endpoint}/{tail}")
        state = reply.get("status")
        if not isinstance(state, str) or state not in _STATES:
            raise LtxVideoError("LTX returned an unrecognized job status", 502)
        result: VideoJobStatus = {
            "id": job_id,
            "model": model,
            "status": _STATES[state],
        }
        if isinstance(created := reply.get("created_at"), str) and created:
            result["createdAt"] = created
        if isinstance(completed := reply.get("completed_at"), str) and completed:
            result["completedAt"] = completed
        if state == "completed":
            payload = reply.get("result")
            url = payload.get("video_url") if isinstance(payload, dict) else None
            if not isinstance(url, str) or not url:
                raise LtxVideoError("LTX completed a job without a video URL", 502)
            result["result"] = {"url": url, "mimeType": "video/mp4"}
        elif state == "failed":
            error = reply.get("error")
            error = error if isinstance(error, dict) else {}
            message = error.get("message")
            result["error"] = {
                "message": message.replace(config[1], "[redacted]")
                if isinstance(message, str)
                else "LTX video generation failed."
            }
            if isinstance(kind := error.get("type"), str) and kind:
                result["error"]["type"] = kind.replace(config[1], "[redacted]")
        return result
