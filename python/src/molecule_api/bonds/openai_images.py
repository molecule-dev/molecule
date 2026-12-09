"""OpenAI Images generation and multipart editing."""

import os
from math import isnan
from urllib.parse import urlsplit

from molecule_api.ai_image_generation import (
    ImageEditParams,
    ImageGenerateParams,
    ImageGenerationError,
    ImageGenerationResult,
)
from molecule_api.bonds.image_wire import ImageEndpoint, Upload, image_bytes, map_image
from molecule_api.secrets import SecretDefinition


def normalize_size(size: str, model: str) -> str:
    if not model.startswith(("gpt-image", "dall-e-3")):
        return size
    gpt = model.startswith("gpt-image")
    side = "1536" if gpt else "1792"
    if size in ("1024x1024", f"1024x{side}", f"{side}x1024") or (
        gpt and size == "auto"
    ):
        return size
    try:
        width, height = (float(part) for part in size.split("x")[:2])
    except ValueError:
        return "1024x1024"
    if not width or not height or isnan(width) or isnan(height) or width == height:
        return "1024x1024"
    return f"{side}x1024" if width > height else f"1024x{side}"


class OpenAIImageGeneration:
    name = "openai"
    secret_definitions = (
        SecretDefinition(
            "OPENAI_API_KEY",
            "OpenAI API key.",
            help_url="https://platform.openai.com/api-keys",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        default_model: str = "gpt-image-1",
        base_url: str | None = None,
        default_size: str = "1024x1024",
        default_quality: str | None = None,
        timeout: float = 120,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("OPENAI_API_KEY")
        self._model, self._size, self._quality = (
            default_model,
            default_size,
            default_quality,
        )
        base = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        self._official = urlsplit(base).hostname == "api.openai.com"
        if not base.endswith("/v1"):
            base += "/v1"
        self._endpoint = ImageEndpoint(
            "OpenAI",
            base,
            headers={"Authorization": f"Bearer {self._key}"} if self._key else {},
            timeout=timeout,
            retries=frozenset({429, 503, 529}),
        )

    def _check_key(self) -> None:
        if self._official and not self._key:
            raise ImageGenerationError(
                "Set OPENAI_API_KEY to use OpenAI image generation"
            )

    async def generate(self, params: ImageGenerateParams) -> ImageGenerationResult:
        self._check_key()
        model = params.get("model", self._model)
        body: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": params.get("n", 1),
            "size": normalize_size(params.get("size", self._size), model),
        }
        if model.startswith("gpt-image"):
            body["output_format"] = "png"
        elif params.get("responseFormat") == "base64":
            body["response_format"] = "b64_json"
        if quality := params.get("quality") or self._quality:
            body["quality"] = quality
        raw = await self._endpoint.json("/images/generations", body)
        return self._result(raw.get("data"), model)

    async def edit(self, params: ImageEditParams) -> ImageGenerationResult:
        self._check_key()
        model = params.get("model", self._model)
        fields: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": params.get("n"),
            "size": params.get("size") or None,
        }
        uploads: list[Upload] = [
            ("image", ("image.png", image_bytes(params["image"]), "image/png"))
        ]
        if mask := params.get("mask"):
            uploads.append(("mask", ("mask.png", image_bytes(mask), "image/png")))
        response = await self._endpoint.upload("/images/edits", fields, uploads)
        return self._result(self._endpoint.parse(response).get("data"), model)

    @staticmethod
    def _result(data: object, model: str) -> ImageGenerationResult:
        if not isinstance(data, list):
            raise ImageGenerationError("OpenAI image response omitted the image list")
        return {"images": [map_image(item) for item in data], "model": model}

    async def close(self) -> None:
        await self._endpoint.close()
