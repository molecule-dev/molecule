"""Molecule hosted text-to-image generation with local parameter validation."""

from collections.abc import Mapping

from molecule_api.ai_image_generation import (
    GeneratedImage,
    ImageGenerateParams,
    ImageGenerationResult,
)
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)

MAX_PROMPT_CHARS = 2000
MAX_IMAGES = 4
MODELS = ("gpt-image-1.5", "gpt-image-1", "gpt-image-1-mini")
SIZES = ("1024x1024", "1024x1536", "1536x1024")
QUALITIES = ("low", "medium", "high")
_HINTS = {
    400: "The hosted image-generation service refused the prompt or an option.",
    401: "Check that MOLECULE_API_KEY has the broker:image-generation scope.",
    402: "The project's image-generation allowance has been used.",
    413: "Hosted image generation accepts prompts up to 2000 characters.",
    429: "The hosted image-generation service has rate limited the project.",
    503: "The hosted image-generation service is temporarily unavailable.",
}


class MoleculeImageGeneration:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 120_000,
    ) -> None:
        self._client = HostedMoleculeClient(
            "image-generation",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys=("hostedServices.error.contentFlagged",),
            max_bytes=64_000_000,
        )

    async def generate(self, params: ImageGenerateParams) -> ImageGenerationResult:
        prompt = params.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise MoleculeServiceError("An image prompt must be nonempty text.", 400)
        if (
            len(prompt.encode("utf-16-le", errors="surrogatepass")) // 2
            > MAX_PROMPT_CHARS
        ):
            raise MoleculeServiceError(
                _HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        payload: dict[str, object] = {"prompt": prompt}
        if "n" in params:
            count = params["n"]
            if type(count) is not int or not 1 <= count <= MAX_IMAGES:
                raise MoleculeServiceError(
                    "Choose an image count from 1 to 4.",
                    400,
                    "hostedServices.error.invalidInput",
                )
            payload["n"] = count
        requested = dict(params)
        for field, allowed in (
            ("model", MODELS),
            ("size", SIZES),
            ("quality", QUALITIES),
        ):
            if field in requested:
                if requested[field] not in allowed:
                    raise MoleculeServiceError(
                        f"Choose a supported image {field}.",
                        400,
                        "hostedServices.error.invalidInput",
                    )
                payload[field] = requested[field]
        result = await self._client.post("generate", payload)
        data, model = result.get("images"), result.get("model")
        if not isinstance(data, list) or not isinstance(model, str):
            raise MoleculeServiceError(
                "The hosted image-generation response was malformed.", 502
            )
        images: list[GeneratedImage] = []
        for item in data:
            if not isinstance(item, Mapping):
                raise MoleculeServiceError(
                    "The hosted image-generation response contained an invalid image.",
                    502,
                )
            image: GeneratedImage = {}
            if isinstance(encoded := item.get("base64"), str):
                image["base64"] = encoded
            if isinstance(revised := item.get("revisedPrompt"), str):
                image["revisedPrompt"] = revised
            if type(seed := item.get("seed")) is int:
                image["seed"] = seed
            images.append(image)
        return {"images": images, "model": model}
