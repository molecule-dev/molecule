"""MiniMax H3-Image generation and ordered multi-reference editing."""

import logging
import os
import re
from base64 import b64encode

from molecule_api.ai_image_generation import (
    GeneratedImage,
    ImageData,
    ImageEditParams,
    ImageGenerateParams,
    ImageGenerationError,
    ImageGenerationResult,
)
from molecule_api.bonds.image_wire import (
    ImageEndpoint,
    image_bytes,
    image_mime,
    map_image,
    public_error_code,
)
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

DEFAULT_MODEL = "MiniMax-H3-Image"
MODELS = (DEFAULT_MODEL, "MiniMax-H3-Image-Highspeed")
MAX_REFERENCE_IMAGES = 16
_SIZE = re.compile(r"[0-9]+x[0-9]+\Z")
_logger = logging.getLogger(__name__)


class MiniMaxImageError(ImageGenerationError):
    pass


def image_reference(source: ImageData) -> str:
    if isinstance(source, str):
        trimmed = source.strip()
        if trimmed.lower().startswith(("https://", "http://", "mm_file:", "data:")):
            return trimmed
    raw = image_bytes(source)
    return f"data:{image_mime(raw)};base64,{b64encode(raw).decode('ascii')}"


class MiniMaxImageGeneration:
    name = "minimax"
    secret_definitions = (SecretDefinition("MINIMAX_API_KEY", "MiniMax API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str | None = None,
        timeout_ms: float = 610_000,
        disable_prompt_enhanced: bool = False,
    ) -> None:
        self._key, self._base, self._model = api_key, base_url, default_model
        self._timeout, self._disable_prompt_enhanced = (
            timeout_ms / 1000,
            disable_prompt_enhanced,
        )

    def _body(self, params: ImageGenerateParams | ImageEditParams) -> dict[str, object]:
        model = (
            params.get("model")
            or self._model
            or os.getenv("MINIMAX_IMAGE_MODEL")
            or DEFAULT_MODEL
        )
        if model not in MODELS:
            raise MiniMaxImageError(
                "Choose a supported MiniMax H3-Image model", status=400
            )
        count = params.get("n", 1)
        if type(count) is not int or not 1 <= count <= 10:
            raise MiniMaxImageError(
                "MiniMax image count must be an integer from 1 to 10", status=400
            )
        payload: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": count,
        }
        size = params.get("size")
        if size is not None and size != "auto":
            if not _SIZE.fullmatch(size.strip()):
                raise MiniMaxImageError(
                    "MiniMax image size must be WIDTHxHEIGHT or auto", status=400
                )
            payload["size"] = size.strip()
        if params.get("responseFormat") == "base64":
            payload["response_format"] = "b64_json"
        if self._disable_prompt_enhanced:
            payload["disable_prompt_enhanced"] = True
        return payload

    def _credential(self) -> str:
        key = self._key if self._key is not None else os.getenv("MINIMAX_API_KEY")
        if not key or not key.strip():
            raise ApiError(
                503,
                "config.notConfigured",
                "Set MINIMAX_API_KEY to use MiniMax image generation.",
            )
        return key

    async def generate(self, params: ImageGenerateParams) -> ImageGenerationResult:
        key = self._credential()
        return await self._request("generations", self._body(params), key)

    async def edit(self, params: ImageEditParams) -> ImageGenerationResult:
        key = self._credential()
        payload = self._body(params)
        if "mask" in params:
            raise MiniMaxImageError(
                "MiniMax reference editing does not support masks", status=400
            )
        sources = [params["image"], *params.get("images", ())]
        if len(sources) > MAX_REFERENCE_IMAGES:
            raise MiniMaxImageError(
                "MiniMax accepts up to 16 reference images per edit", status=400
            )
        payload["images"] = [
            {"image_url": image_reference(source)} for source in sources
        ]
        return await self._request("edits", payload, key)

    async def _request(
        self, operation: str, payload: dict[str, object], key: str
    ) -> ImageGenerationResult:
        base = (
            (self._base or os.getenv("MINIMAX_BASE_URL") or "https://api.minimax.io")
            .strip()
            .rstrip("/")
        )
        if not base.endswith("/v1"):
            base += "/v1"
        endpoint = ImageEndpoint(
            "MiniMax",
            base,
            headers={"Authorization": f"Bearer {key}"},
            timeout=self._timeout,
        )
        try:
            result = await endpoint.json(f"/images/{operation}", payload)
        except ImageGenerationError as error:
            raise MiniMaxImageError(
                str(error), status=error.status, code=error.code
            ) from None
        finally:
            await endpoint.close()
        data = result.get("data")
        successes: list[GeneratedImage] = []
        first_error = None
        failed = 0
        for item in data if isinstance(data, list) else ():
            if not isinstance(item, dict) or item.get("error"):
                failed += 1
                error_item = item.get("error") if isinstance(item, dict) else None
                if first_error is None and isinstance(error_item, dict):
                    first_error = public_error_code(error_item.get("code"))
                continue
            image = map_image(item)
            if image.get("url") or image.get("base64"):
                successes.append(image)
            else:
                failed += 1
        if failed:
            _logger.warning("MiniMax reported %d failed image items", failed)
        if not successes:
            raise MiniMaxImageError(
                "MiniMax returned no successful images", status=502, code=first_error
            )
        return {"images": successes, "model": str(payload["model"])}
