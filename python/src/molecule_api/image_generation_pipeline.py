"""Dispatch image generation and optionally refine prompts with a chat provider."""

from collections.abc import Callable
from typing import Literal, NotRequired, TypedDict

from molecule_api.ai import AI
from molecule_api.ai_image_generation import (
    AIImageGeneration,
    ImageGenerateParams,
    ImageGenerationError,
)
from molecule_api.bond import BondRegistry

type GenerationStatus = Literal["succeeded", "failed", "queued"]


class ImageGenerationOutcome(TypedDict):
    imageUrl: str | None
    revisedPrompt: str | None
    status: GenerationStatus
    error: str | None


class RunImageGenerationOptions(TypedDict):
    prompt: str
    size: NotRequired[str]
    style: NotRequired[str]
    model: NotRequired[str]
    provider: NotRequired[str]
    stylePromptModifier: NotRequired[str | None]
    resolveModel: NotRequired[Callable[[str | None, str], str | None]]


class EnhancePromptOptions(TypedDict):
    prompt: str
    providerName: NotRequired[str]
    system: NotRequired[str]
    maxTokens: NotRequired[int]
    temperature: NotRequired[float]


class EnhancePromptResult(TypedDict):
    text: str
    enhanced: bool


_ENHANCE_SYSTEM = (
    "You are an expert prompt engineer for AI image generators. Rewrite the user-supplied prompt so it produces a more striking image. "
    "Keep the subject identical; add concrete composition, lighting, lens and material direction. Respond with ONLY the rewritten prompt, no preamble."
)


def apply_style_to_prompt(prompt: str, modifier: str | None) -> str:
    style = modifier.strip() if modifier else ""
    return f"{prompt}, {style}" if style else prompt


def default_resolve_model(brand_model: str | None, provider: str) -> str | None:
    if not brand_model:
        return None
    if brand_model.startswith(("gpt-image", "dall-e")):
        return brand_model
    if provider == "openai":
        return "dall-e-3" if brand_model == "reverie-print" else "gpt-image-1"
    return None


class ImageGenerationPipeline:
    def __init__(self, bonds: BondRegistry) -> None:
        self._models = AI(bonds)
        self._images = AIImageGeneration(bonds)

    async def run_image_generation(
        self, options: RunImageGenerationOptions
    ) -> ImageGenerationOutcome:
        provider = self._images.get_provider()
        if provider is None:
            return {
                "imageUrl": None,
                "revisedPrompt": None,
                "status": "queued",
                "error": None,
            }
        choose = options.get("resolveModel", default_resolve_model)
        params: ImageGenerateParams = {
            "prompt": apply_style_to_prompt(
                options["prompt"], options.get("stylePromptModifier")
            ),
            "size": options.get("size", "1024x1024"),
            "style": options.get("style", "natural"),
        }
        if (
            model := choose(options.get("model"), options.get("provider", "openai"))
        ) is not None:
            params["model"] = model
        try:
            images = (await provider.generate(params))["images"]
        except ImageGenerationError as error:
            return {
                "imageUrl": None,
                "revisedPrompt": None,
                "status": "failed",
                "error": str(error),
            }
        except Exception:  # noqa: BLE001 - normalize provider failure for callers
            return {
                "imageUrl": None,
                "revisedPrompt": None,
                "status": "failed",
                "error": "Image generation failed",
            }
        first = images[0] if images else {}
        url = first.get("url")
        if url is None and (encoded := first.get("base64")):
            url = f"data:{first.get('mimeType', 'image/png')};base64,{encoded}"
        return {
            "imageUrl": url,
            "revisedPrompt": first.get("revisedPrompt"),
            "status": "succeeded" if url else "failed",
            "error": None if url else "Provider returned no image",
        }

    async def enhance_prompt(
        self, options: EnhancePromptOptions
    ) -> EnhancePromptResult:
        fallback: EnhancePromptResult = {"text": options["prompt"], "enhanced": False}
        name = options.get("providerName")
        model = self._models.get_provider_by_name(name) if name else None
        if model is None:
            model = self._models.get_provider()
        if model is None:
            return fallback
        text = []
        try:
            async for event in model.chat(
                {
                    "maxTokens": options.get("maxTokens", 600),
                    "temperature": options.get("temperature", 0.7),
                    "system": options.get("system", _ENHANCE_SYSTEM),
                    "messages": [{"role": "user", "content": options["prompt"]}],
                }
            ):
                if event["type"] == "error":
                    return fallback
                if event["type"] == "text":
                    text.append(event["content"])
        except Exception:  # noqa: BLE001 - the original prompt is usable on provider failure
            return fallback
        enhanced = "".join(text).strip()
        return {"text": enhanced, "enhanced": True} if enhanced else fallback
