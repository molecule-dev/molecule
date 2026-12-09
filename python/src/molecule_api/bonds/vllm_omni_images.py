"""vLLM-Omni Images API for self-hosted text and reference generation."""

import os
import re
from collections.abc import Mapping, Sequence
from math import log

from molecule_api.ai_image_generation import (
    GenerateImageParams,
    ImageData,
    ImageEditParams,
    ImageGenerateParams,
    ImageGenerationError,
    ImageGenerationResult,
    ImageToImageParams,
)
from molecule_api.bonds.image_wire import (
    ImageEndpoint,
    Upload,
    image_bytes,
    image_mime,
    map_image,
)
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

QWEN_IMAGE_MODEL = "Qwen/Qwen-Image-2.1"
MINIMAX_H3_IMAGE_MODEL = "MiniMaxAI/MiniMax-H3-Image"
QWEN_IMAGE_SIZES = {
    "1:1": "2048x2048",
    "4:3": "2400x1792",
    "3:4": "1792x2400",
    "3:2": "2528x1696",
    "2:3": "1696x2528",
    "16:9": "2752x1536",
    "9:16": "1536x2752",
}
MINIMAX_H3_IMAGE_SIZES = {
    "1:1": "4096x4096",
    "4:3": "4736x3552",
    "3:4": "3552x4736",
    "3:2": "5024x3360",
    "2:3": "3360x5024",
    "16:9": "5472x3072",
    "9:16": "3072x5472",
    "21:9": "6272x2688",
}
_SIZE = re.compile(r"([0-9]+)x([0-9]+)\Z")
_DATA_URL = re.compile(r"^data:[^;,]+;base64,")


class VllmOmniImageError(ImageGenerationError):
    pass


def is_qwen_image(model: str) -> bool:
    return model.lower().endswith("qwen-image-2.1")


def is_minimax_h3_image(model: str) -> bool:
    return "minimax-h3-image" in model.lower()


def _size_table(model: str) -> Mapping[str, str]:
    if is_qwen_image(model):
        return QWEN_IMAGE_SIZES
    return MINIMAX_H3_IMAGE_SIZES if is_minimax_h3_image(model) else {}


def _log_aspect(size: str) -> float:
    width, height = map(int, size.split("x"))
    return log(width / height)


def _nearest(size: str, table: Mapping[str, str]) -> str:
    match = _SIZE.fullmatch(size.strip())
    if not match or not table or not int(match[1]) or not int(match[2]):
        return size
    aspect = _log_aspect(match[0])
    return min(table.values(), key=lambda native: abs(_log_aspect(native) - aspect))


def nearest_qwen_image_size(size: str) -> str:
    return _nearest(size, QWEN_IMAGE_SIZES)


def nearest_minimax_h3_image_size(size: str) -> str:
    return _nearest(size, MINIMAX_H3_IMAGE_SIZES)


def transparent_prompt(description: str) -> str:
    subject = description.strip().rstrip(".")
    return f"This is an RGBA image with transparency. {subject}. The image has alpha channel and the background is transparent."


def _size(size: str | None, model: str) -> str | None:
    if size:
        return _nearest(size, _size_table(model))
    return MINIMAX_H3_IMAGE_SIZES["1:1"] if is_minimax_h3_image(model) else None


def _size_from_dimensions(params: GenerateImageParams, model: str) -> str | None:
    width, height = params.get("width"), params.get("height")
    if width and height:
        return _size(f"{width}x{height}", model)
    table = _size_table(model)
    if table and (aspect := params.get("aspectRatio")):
        if native := table.get(aspect.strip()):
            return native
        parts = aspect.split(":")
        if len(parts) == 2 and all(
            part.isdecimal() and int(part) > 0 for part in parts
        ):
            return _size("x".join(parts), model)
    return _size(None, model)


def _h3_controls(params: GenerateImageParams) -> None:
    if params.get("steps", 6) != 6 or params.get("guidanceScale", 1) != 1:
        raise VllmOmniImageError(
            "MiniMax H3-Image uses six steps and a guidance scale of one", status=400
        )
    if "negativePrompt" in params:
        raise VllmOmniImageError(
            "MiniMax H3-Image does not accept a negative prompt", status=400
        )


def _upload(field: str, stem: str, source: ImageData) -> Upload:
    content = image_bytes(
        _DATA_URL.sub("", source) if isinstance(source, str) else source
    )
    mime = image_mime(content)
    extension = "jpg" if mime == "image/jpeg" else mime.removeprefix("image/")
    return field, (f"{stem}.{extension}", content, mime)


class VllmOmniImageGeneration:
    name = "vllm-omni"
    secret_definitions = (
        SecretDefinition("VLLM_OMNI_BASE_URL", "vLLM-Omni server URL."),
        SecretDefinition(
            "VLLM_OMNI_API_KEY", "Optional vLLM-Omni API key.", required=False
        ),
        SecretDefinition(
            "VLLM_OMNI_MODEL", "vLLM-Omni diffusion model.", required=False
        ),
    )

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        default_model: str | None = None,
        timeout_ms: float = 300_000,
    ) -> None:
        self._base, self._key, self._model, self._timeout = (
            base_url,
            api_key,
            default_model,
            timeout_ms / 1000,
        )

    def _resolve(self, model: str | None) -> tuple[str, str]:
        base = self._base if self._base is not None else os.getenv("VLLM_OMNI_BASE_URL")
        if not base or not base.strip():
            raise ApiError(
                503,
                "config.notConfigured",
                "Set VLLM_OMNI_BASE_URL to use vLLM-Omni image generation.",
            )
        resolved_model = (
            model
            if model is not None
            else self._model or os.getenv("VLLM_OMNI_MODEL") or QWEN_IMAGE_MODEL
        )
        return base.strip().rstrip("/").removesuffix("/v1") + "/v1", resolved_model

    async def generate(self, params: ImageGenerateParams) -> ImageGenerationResult:
        base, model = self._resolve(params.get("model"))
        body: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": params.get("n", 1),
            "response_format": "b64_json",
            "size": _size(params.get("size"), model),
        }
        return await self._request(base, model, "generations", body)

    async def generate_image(
        self, params: GenerateImageParams
    ) -> ImageGenerationResult:
        base, model = self._resolve(params.get("model"))
        body: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": params.get("count", 1),
            "response_format": "b64_json",
            "size": _size_from_dimensions(params, model),
            "seed": params.get("seed"),
        }
        if is_minimax_h3_image(model):
            _h3_controls(params)
        else:
            body.update(
                negative_prompt=params.get("negativePrompt") or None,
                num_inference_steps=params.get("steps"),
                true_cfg_scale=params.get("guidanceScale"),
            )
        return await self._request(
            base, model, "generations", body, seed=params.get("seed")
        )

    async def edit(self, params: ImageEditParams) -> ImageGenerationResult:
        base, model = self._resolve(params.get("model"))
        h3 = is_minimax_h3_image(model)
        if h3 and "mask" in params:
            raise VllmOmniImageError(
                "MiniMax H3-Image does not support masked editing", status=400
            )
        references = [params["image"], *params.get("images", ())]
        cap = 16 if h3 else 10 if is_qwen_image(model) else None
        if cap is not None and len(references) > cap:
            raise VllmOmniImageError(f"Choose up to {cap} reference images", status=400)
        uploads = [
            _upload("image", f"image-{index}", reference)
            for index, reference in enumerate(references)
        ]
        if mask := params.get("mask"):
            uploads.append(_upload("mask_image", "mask", mask))
        body: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "response_format": "b64_json",
            "n": params.get("n"),
            "size": _size(params.get("size"), model),
        }
        return await self._request(base, model, "edits", body, uploads=uploads)

    async def image_to_image(self, params: ImageToImageParams) -> ImageGenerationResult:
        base, model = self._resolve(params.get("model"))
        output = params.get("outputFormat")
        body: dict[str, object] = {
            "model": model,
            "prompt": params["prompt"],
            "n": params.get("count"),
            "response_format": "b64_json",
            "size": _size_from_dimensions(params, model),
            "seed": params.get("seed"),
        }
        if is_minimax_h3_image(model):
            _h3_controls(params)
            if output not in (None, "png"):
                raise VllmOmniImageError(
                    "MiniMax H3-Image outputs PNG images", status=400
                )
        else:
            body.update(
                output_format=output,
                negative_prompt=params.get("negativePrompt") or None,
                num_inference_steps=params.get("steps"),
                guidance_scale=params.get("guidanceScale"),
            )
        return await self._request(
            base,
            model,
            "edits",
            body,
            uploads=[_upload("image", "image", params["image"])],
            output=output or "png",
            seed=params.get("seed"),
        )

    async def _request(
        self,
        base: str,
        model: str,
        operation: str,
        body: Mapping[str, object],
        *,
        uploads: Sequence[Upload] = (),
        output: str = "png",
        seed: int | None = None,
    ) -> ImageGenerationResult:
        key = self._key if self._key is not None else os.getenv("VLLM_OMNI_API_KEY")
        endpoint = ImageEndpoint(
            "vLLM-Omni",
            base,
            headers={"Authorization": f"Bearer {key}"} if key else {},
            timeout=self._timeout,
        )
        path = f"/images/{operation}"
        try:
            if uploads:
                packet = endpoint.parse(await endpoint.upload(path, body, uploads))
            else:
                packet = await endpoint.json(
                    path,
                    {
                        field: value
                        for field, value in body.items()
                        if value is not None
                    },
                )
        except ImageGenerationError as error:
            raise VllmOmniImageError(
                str(error), status=error.status, code=error.code
            ) from None
        finally:
            await endpoint.close()
        data = packet.get("data")
        images = []
        for raw in data if isinstance(data, list) else ():
            image = map_image(raw)
            image["mimeType"] = f"image/{output}"
            if seed is not None:
                image["seed"] = seed
            images.append(image)
        return {"images": images, "model": model}
