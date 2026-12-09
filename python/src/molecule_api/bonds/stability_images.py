"""Stability image generation, transformation, and conservative upscaling."""

import os
from collections.abc import Mapping, Sequence
from typing import cast

from molecule_api.ai_image_generation import (
    GeneratedImage,
    GenerateImageParams,
    ImageGenerateParams,
    ImageGenerationError,
    ImageGenerationResult,
    ImageToImageParams,
    UpscaleImageParams,
)
from molecule_api.bonds.image_wire import ImageEndpoint, Upload, image_bytes
from molecule_api.secrets import SecretDefinition

_SD3 = frozenset(
    {
        "sd3.5-large",
        "sd3.5-large-turbo",
        "sd3.5-medium",
        "sd3-large",
        "sd3-large-turbo",
        "sd3-medium",
    }
)
_ASPECTS = {
    "1:1": 1,
    "16:9": 16 / 9,
    "9:16": 9 / 16,
    "21:9": 21 / 9,
    "9:21": 9 / 21,
    "2:3": 2 / 3,
    "3:2": 3 / 2,
    "4:5": 4 / 5,
    "5:4": 5 / 4,
}
_IMAGES = "/v2beta/stable-image"


def closest_aspect(width: int, height: int) -> str:
    ratio = width / height if height else float("inf")
    return min(_ASPECTS, key=lambda name: abs(ratio - _ASPECTS[name]))


class StabilityImageGeneration:
    name = "stability"
    secret_definitions = (
        SecretDefinition(
            "STABILITY_API_KEY",
            "Stability AI API key.",
            help_url="https://platform.stability.ai/account/keys",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str = "sd3.5-large",
        max_retries: int = 3,
        timeout: float = 120,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("STABILITY_API_KEY")
        self._model = default_model
        self._endpoint = ImageEndpoint(
            "Stability AI",
            base_url or os.getenv("STABILITY_BASE_URL") or "https://api.stability.ai",
            headers={
                "Authorization": f"Bearer {self._key}",
                "Accept": "application/json",
            },
            retries=frozenset({429, 500, 502, 503, 529}),
            max_retries=max_retries,
            timeout=timeout,
        )

    async def generate(
        self, params: ImageGenerateParams | GenerateImageParams
    ) -> ImageGenerationResult:
        model = params.get("model", self._model)
        fields = cast(GenerateImageParams, params)
        output = str(fields.get("outputFormat", "png"))
        width, height = fields.get("width"), fields.get("height")
        aspect = fields.get("aspectRatio")
        payload: dict[str, object] = {
            "prompt": params["prompt"],
            "output_format": output,
        }
        if aspect:
            payload["aspect_ratio"] = aspect
        elif width or height:
            if model in ("core", "ultra"):
                payload["aspect_ratio"] = closest_aspect(width or 1024, height or 1024)
            else:
                payload.update(width=width or None, height=height or None)
        if model in _SD3:
            payload.update(model=model, steps=fields.get("steps"))
        elif fields.get("stylePreset"):
            payload["style_preset"] = fields["stylePreset"]
        if fields.get("negativePrompt"):
            payload["negative_prompt"] = fields["negativePrompt"]
        payload["cfg_scale"] = fields.get("guidanceScale")
        path = f"{_IMAGES}/generate/{model if model in ('core', 'ultra') else 'sd3'}"
        return await self._generate_images(
            path, model, output, payload, (), fields.get("seed"), fields.get("count", 1)
        )

    async def image_to_image(self, params: ImageToImageParams) -> ImageGenerationResult:
        model = params.get("model", self._model)
        output = params.get("outputFormat", "png")
        payload: dict[str, object] = {
            "prompt": params["prompt"],
            "output_format": output,
            "mode": "image-to-image",
            "model": model if model in _SD3 else None,
            "strength": params.get("strength"),
            "negative_prompt": params.get("negativePrompt") or None,
        }
        image: Upload = (
            "image",
            ("image.png", image_bytes(params["image"]), "application/octet-stream"),
        )
        return await self._generate_images(
            f"{_IMAGES}/generate/sd3",
            model,
            output,
            payload,
            (image,),
            params.get("seed"),
            params.get("count", 1),
        )

    async def upscale(self, params: UpscaleImageParams) -> ImageGenerationResult:
        output = params.get("outputFormat", "png")
        payload = {
            "output_format": output,
            "prompt": params.get("prompt") or None,
            "width": params.get("width") or None,
            "height": params.get("height") or None,
        }
        image: Upload = (
            "image",
            ("image.png", image_bytes(params["image"]), "application/octet-stream"),
        )
        return await self._generate_images(
            f"{_IMAGES}/upscale/conservative",
            "upscale-conservative",
            output,
            payload,
            (image,),
            None,
            1,
        )

    async def _generate_images(
        self,
        path: str,
        model: str,
        output: str,
        payload: Mapping[str, object],
        uploads: Sequence[Upload],
        seed: int | None,
        count: int,
    ) -> ImageGenerationResult:
        if not self._key:
            raise ImageGenerationError(
                "Set STABILITY_API_KEY to use Stability image generation"
            )
        images = []
        for index in range(count):
            response = await self._endpoint.upload(
                path,
                {**payload, "seed": seed + index if seed is not None else None},
                uploads,
            )
            image: GeneratedImage = {"mimeType": f"image/{output}"}
            actual_seed: object = None
            if "application/json" in response.headers.get("Content-Type", ""):
                packet = self._endpoint.parse(response)
                encoded = packet.get("image")
                if not isinstance(encoded, str) or not encoded:
                    raise ImageGenerationError("Stability AI omitted the image data")
                image["base64"] = encoded
                image["data"] = image_bytes(encoded)
                actual_seed = packet.get("seed")
            elif response.content:
                image["data"] = response.content
                if (header := response.headers.get("X-Seed", "")).isdigit():
                    actual_seed = int(header)
            else:
                raise ImageGenerationError("Stability AI returned an empty image")
            if type(actual_seed) is int:
                image["seed"] = actual_seed
            images.append(image)
        return {"images": images, "model": model}

    async def close(self) -> None:
        await self._endpoint.close()
