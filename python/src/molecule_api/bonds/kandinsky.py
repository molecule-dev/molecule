"""Kandinsky video generation through self-hosted vLLM-Omni."""

import asyncio
import base64
import math
import os
import re
from collections import OrderedDict
from datetime import UTC, datetime
from hashlib import sha256
from urllib.parse import quote, urlsplit

import httpx

from molecule_api.ai_video_generation import (
    VideoGenerateParams,
    VideoJob,
    VideoJobResult,
    VideoJobState,
    VideoJobStatus,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.js_values import js_string

DEFAULT_MODEL = "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers"
DEFAULT_SIZE = "864x480"
FPS = 24
DISTILLED_STEPS = 10
DISTILLED_GUIDANCE = 1
DIMENSION_MULTIPLE = 16
_STATUSES: dict[str, VideoJobState] = {
    "queued": "pending",
    "pending": "pending",
    "in_progress": "processing",
    "processing": "processing",
    "completed": "completed",
    "failed": "failed",
}


def kandinsky_dimension(value: float) -> int:
    return max(
        DIMENSION_MULTIPLE,
        math.floor(value / DIMENSION_MULTIPLE + 0.5) * DIMENSION_MULTIPLE,
    )


def frames_for_duration(duration: float, fps: float) -> int:
    count = duration * (fps if fps > 0 else FPS)
    if not math.isfinite(count):
        raise ValueError("Kandinsky clip duration must yield a finite frame count")
    target = max(1, math.floor(count + 0.5))
    return 1 + 4 * math.floor((target - 1) / 4 + 0.5)


def _iso(value: object) -> str | None:
    if isinstance(value, str):
        return value if value.strip() else None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            return (
                datetime.fromtimestamp(value, UTC)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )
        except (ValueError, OverflowError, OSError):
            return None
    return None


def _job_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and not re.search(r"[?#]", value)
        and all(
            segment and not re.fullmatch(r"(?:\.|%2e){1,2}", segment, re.IGNORECASE)
            for segment in value.split("/")
        )
    )


def _error_code(value: object, credential: str) -> str | None:
    if type(value) not in (str, int, float):
        return None
    code = js_string(value)
    if re.fullmatch(r"[a-zA-Z0-9_.:-]{1,50}", code) and (
        not credential or credential not in code
    ):
        return code
    return None


def _image(value: bytes | str) -> tuple[str, bytes, str]:
    if isinstance(value, str):
        value = base64.b64decode(
            re.sub(r"^data:[^;,]+;base64,", "", value), validate=True
        )
    if value.startswith(b"\xff\xd8\xff"):
        return "first-frame.jpg", value, "image/jpeg"
    if value.startswith(b"RIFF") and value[8:12] == b"WEBP":
        return "first-frame.webp", value, "image/webp"
    return "first-frame.png", value, "image/png"


class KandinskyVideo:
    name = "kandinsky"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        default_model: str | None = None,
        timeout: float = 300,
    ):
        self._base_url = base_url
        self._api_key = api_key
        self._default_model = default_model
        self._timeout = timeout
        self._content: OrderedDict[tuple[str, bytes], asyncio.Task[bytes]] = (
            OrderedDict()
        )

    def _config(self) -> tuple[str, str, str]:
        configured_url = (
            self._base_url
            if self._base_url is not None
            else os.getenv("KANDINSKY_BASE_URL", "")
        )
        base = configured_url.strip().rstrip("/").removesuffix("/v1")
        try:
            parsed = urlsplit(base)
        except ValueError:
            raise VendorError(
                "NOT_CONFIGURED", "Set KANDINSKY_BASE_URL to an HTTP(S) URL."
            ) from None
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.query
            or parsed.fragment
            or parsed.username
        ):
            raise VendorError(
                "NOT_CONFIGURED", "Set KANDINSKY_BASE_URL to an HTTP(S) URL."
            )
        token = (
            self._api_key
            if self._api_key is not None
            else os.getenv("KANDINSKY_API_KEY", "")
        )
        return (
            base,
            token,
            self._default_model or os.getenv("KANDINSKY_MODEL") or DEFAULT_MODEL,
        )

    async def _request(
        self,
        url: str,
        token: str,
        *,
        files: dict | None = None,
        binary: bool = False,
    ):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            async with (
                asyncio.timeout(self._timeout),
                httpx.AsyncClient(
                    timeout=self._timeout, follow_redirects=False
                ) as client,
            ):
                response = await client.request(
                    "POST" if files else "GET", url, headers=headers, files=files
                )
        except (httpx.RequestError, TimeoutError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Kandinsky request failed.", 0
            ) from None
        if not response.is_success:
            try:
                payload = response.json()
            except ValueError:
                payload = None
            error = payload.get("error") if isinstance(payload, dict) else None
            code = (
                error.get("code", error.get("type"))
                if isinstance(error, dict)
                else None
            )
            raise VendorError(
                "UPSTREAM_ERROR",
                f"Kandinsky returned HTTP {response.status_code}.",
                response.status_code,
                vendor_code=_error_code(code, token),
            )
        if binary:
            return response.content
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if not isinstance(payload, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Kandinsky returned an invalid response.", 502
            )
        return payload

    async def generate(self, params: VideoGenerateParams) -> VideoJob:
        base, token, default_model = self._config()
        model = params.get("model", default_model)
        for field in (
            "durationSeconds",
            "fps",
            "seed",
            "steps",
            "guidanceScale",
            "width",
            "height",
        ):
            if field in params and not math.isfinite(params[field]):
                raise VendorError(
                    "INVALID_INPUT", f"Kandinsky {field} must be finite.", 400
                )
        distilled = "-distill" in model.lower()
        if (
            distilled
            and params.get("guidanceScale", DISTILLED_GUIDANCE) != DISTILLED_GUIDANCE
        ):
            raise VendorError(
                "INVALID_INPUT",
                "Kandinsky distilled models require guidance scale 1.",
                400,
            )
        size = (
            params.get("resolution")
            or f"{kandinsky_dimension(params.get('width', 864))}x{kandinsky_dimension(params.get('height', 480))}"
        )
        values = {"model": model, "prompt": params["prompt"], "size": size}
        if negative := params.get("negativePrompt"):
            values["negative_prompt"] = negative
        if "durationSeconds" in params:
            values["num_frames"] = str(
                frames_for_duration(params["durationSeconds"], params.get("fps", FPS))
            )
        if "generateAudio" in params:
            values["sample_audio"] = str(params["generateAudio"]).lower()
        if distilled:
            values.update(
                num_inference_steps=str(DISTILLED_STEPS),
                guidance_scale=str(DISTILLED_GUIDANCE),
            )
        for option, field in (
            ("fps", "fps"),
            ("steps", "num_inference_steps"),
            ("guidanceScale", "guidance_scale"),
            ("seed", "seed"),
        ):
            if option in params:
                values[field] = js_string(params[option])
        parts: dict = {key: (None, value) for key, value in values.items()}
        if "image" in params:
            parts["input_reference"] = _image(params["image"])
        payload = await self._request(f"{base}/v1/videos", token, files=parts)
        if not _job_id(identifier := payload.get("id")):
            raise VendorError(
                "UPSTREAM_ERROR", "Kandinsky returned an invalid job id.", 502
            )
        result: VideoJob = {"id": identifier, "model": model}
        if created := _iso(payload.get("created_at")):
            result["createdAt"] = created
        return result

    async def _download(self, url: str, token: str) -> bytes:
        identity = (url, sha256(token.encode()).digest())
        download = self._content.get(identity)
        if download is None:
            if len(self._content) >= 8:
                self._content.popitem(last=False)
            download = asyncio.create_task(self._request(url, token, binary=True))
            self._content[identity] = download

            def remove_failed(task: asyncio.Task[bytes]) -> None:
                failed = task.cancelled() or task.exception() is not None
                if failed and self._content.get(identity) is task:
                    self._content.pop(identity)

            download.add_done_callback(remove_failed)
        return await asyncio.shield(download)

    async def get_status(self, job_id: str) -> VideoJobStatus:
        if not _job_id(job_id):
            raise VendorError("INVALID_INPUT", "Invalid Kandinsky job id.", 400)
        base, token, _ = self._config()
        encoded_job_id = quote(job_id, safe="!'()*")
        url = f"{base}/v1/videos/{encoded_job_id}"
        payload = await self._request(url, token)
        raw_status = payload.get("status")
        status = _STATUSES.get(raw_status) if isinstance(raw_status, str) else None
        if status is None:
            raise VendorError(
                "UPSTREAM_ERROR", "Kandinsky returned an unknown job status.", 502
            )
        result: VideoJobStatus = {"id": payload.get("id") or job_id, "status": status}
        if created := _iso(payload.get("created_at")):
            result["createdAt"] = created
        if completed := _iso(payload.get("completed_at")):
            result["completedAt"] = completed
        if payload.get("model") is not None:
            result["model"] = payload["model"]
        if status == "completed":
            content_url = f"{url}/content"
            delivery: VideoJobResult
            delivery = (
                {"data": await self._download(content_url, token)}
                if token
                else {"url": content_url}
            )
            delivery["mimeType"] = payload.get("media_type") or "video/mp4"
            if expires := _iso(payload.get("expires_at")):
                delivery["expiresAt"] = expires
            if payload.get("duration_s") is not None:
                delivery["durationSeconds"] = payload["duration_s"]
            result["result"] = delivery
        elif status == "failed":
            result["error"] = {"message": "Kandinsky video generation failed."}
            error = payload.get("error")
            if isinstance(error, dict) and (
                code := _error_code(error.get("code"), token)
            ):
                result["error"]["type"] = code
        return result
