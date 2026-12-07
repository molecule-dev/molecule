"""App-scoped translation provider contracts."""

from collections.abc import Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-translation"
type LanguageType = Literal["source", "target"]
type Formality = Literal["default", "more", "less", "prefer_more", "prefer_less"]
type ModelType = Literal[
    "quality_optimized", "prefer_quality_optimized", "latency_optimized"
]


class TranslateParams(TypedDict):
    text: str | Sequence[str]
    targetLang: str
    sourceLang: NotRequired[str]
    formality: NotRequired[Formality]
    preserveFormatting: NotRequired[bool]
    glossaryId: NotRequired[str]
    tagHandling: NotRequired[Literal["xml", "html"]]
    context: NotRequired[str]
    modelType: NotRequired[ModelType]
    protect: NotRequired[Sequence[str]]


class TranslatedText(TypedDict):
    text: str
    detectedSourceLang: str


class TranslationResult(TypedDict):
    translations: list[TranslatedText]


class SupportedLanguage(TypedDict):
    language: str
    name: str
    supportsFormality: NotRequired[bool]


class TranslationUsage(TypedDict):
    characterCount: int
    characterLimit: float


class AITranslationConfig(TypedDict, total=False):
    apiKey: str
    baseUrl: str


@runtime_checkable
class AITranslationProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def translate(self, params: TranslateParams) -> TranslationResult: ...
    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]: ...
    async def get_usage(self) -> TranslationUsage: ...


@runtime_checkable
class TranslationBondsAware(Protocol):
    def set_default_translation_bonds(self, bonds: BondRegistry) -> None: ...


class AITranslation:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AITranslationProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AITranslationProvider | None:
        return self.require_provider() if self.has_provider() else None

    def require_provider(self) -> AITranslationProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, AITranslationProvider):
            raise TypeError(
                "The AI translation bond must implement AITranslationProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def translate(self, params: TranslateParams) -> TranslationResult:
        return await self.require_provider().translate(params)

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        return await self.require_provider().get_supported_languages(type)

    async def get_usage(self) -> TranslationUsage:
        return await self.require_provider().get_usage()
