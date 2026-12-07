"""App-scoped contracts for generation, editing, and image enhancement."""

from collections.abc import Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-image-generation"
type ImageResponseFormat = Literal["url", "base64"]
type ImageOutputFormat = Literal["png", "jpeg", "webp"]
type ImageData = bytes | str


class ImageGenerationError(RuntimeError):
    def __init__(
        self, message: str, *, status: int | None = None, code: str | None = None
    ) -> None:
        super().__init__(message)
        self.status, self.code = status, code


class ImageGenerateParams(TypedDict):
    prompt: str
    model: NotRequired[str]
    n: NotRequired[int]
    size: NotRequired[str]
    quality: NotRequired[str]
    style: NotRequired[str]
    responseFormat: NotRequired[ImageResponseFormat]


class GenerateImageParams(TypedDict):
    prompt: str
    negativePrompt: NotRequired[str]
    model: NotRequired[str]
    width: NotRequired[int]
    height: NotRequired[int]
    count: NotRequired[int]
    seed: NotRequired[int]
    guidanceScale: NotRequired[float]
    steps: NotRequired[int]
    outputFormat: NotRequired[ImageOutputFormat]
    aspectRatio: NotRequired[str]
    stylePreset: NotRequired[str]


class ImageEditParams(TypedDict):
    image: ImageData
    images: NotRequired[Sequence[ImageData]]
    prompt: str
    mask: NotRequired[ImageData]
    model: NotRequired[str]
    n: NotRequired[int]
    size: NotRequired[str]
    responseFormat: NotRequired[ImageResponseFormat]


class ImageToImageParams(GenerateImageParams):
    image: ImageData
    strength: NotRequired[float]


class UpscaleImageParams(TypedDict):
    image: ImageData
    width: NotRequired[int]
    height: NotRequired[int]
    factor: NotRequired[float]
    prompt: NotRequired[str]
    outputFormat: NotRequired[ImageOutputFormat]


class GeneratedImage(TypedDict, total=False):
    url: str
    base64: str
    revisedPrompt: str
    data: bytes
    mimeType: str
    seed: int


class ImageGenerationResult(TypedDict):
    images: list[GeneratedImage]
    model: str


class AIImageGenerationConfig(TypedDict, total=False):
    apiKey: str
    defaultModel: str
    baseUrl: str


@runtime_checkable
class AIImageGenerationProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def generate(self, params: ImageGenerateParams) -> ImageGenerationResult: ...


@runtime_checkable
class ImageEditingProvider(AIImageGenerationProvider, Protocol):
    async def edit(self, params: ImageEditParams) -> ImageGenerationResult: ...


@runtime_checkable
class StyleImageGenerationProvider(AIImageGenerationProvider, Protocol):
    async def generate_image(
        self, params: GenerateImageParams
    ) -> ImageGenerationResult: ...


@runtime_checkable
class ImageTransformationProvider(AIImageGenerationProvider, Protocol):
    async def image_to_image(
        self, params: ImageToImageParams
    ) -> ImageGenerationResult: ...


@runtime_checkable
class ImageUpscalingProvider(AIImageGenerationProvider, Protocol):
    async def upscale(self, params: UpscaleImageParams) -> ImageGenerationResult: ...


class AIImageGeneration:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AIImageGenerationProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AIImageGenerationProvider | None:
        return self.require_provider() if self.has_provider() else None

    def require_provider(self) -> AIImageGenerationProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, AIImageGenerationProvider):
            raise TypeError(
                "The image generation bond must implement AIImageGenerationProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)
