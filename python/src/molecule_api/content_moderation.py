"""Independent bonds for content classifiers and application-managed reports."""

from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type ModerationCategory = Literal[
    "hate",
    "violence",
    "sexual",
    "self-harm",
    "harassment",
    "dangerous",
    "spam",
    "custom",
]
type ReportStatus = Literal["pending", "reviewing", "resolved", "dismissed"]


class ModerationCategoryResult(TypedDict):
    category: str
    flagged: bool
    score: float


class ModerationResult(TypedDict):
    flagged: bool
    categories: list[ModerationCategoryResult]
    reasoning: NotRequired[str]


class ModerationOptions(TypedDict, total=False):
    categories: list[str]
    threshold: float
    context: str


class ImageModerationOptions(ModerationOptions, total=False):
    mimeType: str


class CreateReportInput(TypedDict):
    resourceType: str
    resourceId: str
    reporterId: str
    reason: str


class Report(CreateReportInput):
    id: str
    status: ReportStatus
    resolution: NotRequired[str]
    resolvedBy: NotRequired[str]
    createdAt: str
    updatedAt: str


class Resolution(TypedDict):
    action: Literal["approve", "reject", "dismiss"]
    reason: NotRequired[str]
    resolvedBy: str


class PaginationOptions(TypedDict, total=False):
    limit: int
    offset: int


class ReportQuery(PaginationOptions, total=False):
    status: ReportStatus
    resourceType: str


class PaginatedResult[Item](TypedDict):
    data: list[Item]
    total: int
    limit: int
    offset: int


class ModerationConfig(TypedDict, total=False):
    threshold: float
    defaultCategories: list[str]
    includeReasoning: bool


@runtime_checkable
class ContentClassifier(Protocol):
    @property
    def name(self) -> str: ...

    async def check(
        self,
        content: str,
        options: ModerationOptions | None = None,
    ) -> ModerationResult: ...


@runtime_checkable
class ImageContentClassifier(ContentClassifier, Protocol):
    async def check_image(
        self,
        image: bytes,
        options: ImageModerationOptions | None = None,
    ) -> ModerationResult: ...


@runtime_checkable
class ContentModerationProvider(ImageContentClassifier, Protocol):
    async def report(self, data: CreateReportInput) -> Report: ...
    async def get_reports(
        self, options: ReportQuery | None = None
    ) -> PaginatedResult[Report]: ...
    async def resolve_report(self, report_id: str, resolution: Resolution) -> None: ...


class ContentModeration:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ContentModerationProvider) -> None:
        self.bonds.bond("content-moderation", provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded("content-moderation")

    def get_provider(self) -> ContentModerationProvider | None:
        value = self.bonds.get("content-moderation")
        if value is None or isinstance(value, ContentModerationProvider):
            return value
        raise TypeError(
            "The content-moderation bond must implement ContentModerationProvider"
        )

    def require_provider(self) -> ContentModerationProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError("Bond a content-moderation provider first")
        return provider

    def set_classifier(self, classifier: ContentClassifier) -> None:
        self.bonds.bond("content-classifier", classifier)

    def has_classifier(self) -> bool:
        return self.bonds.is_bonded("content-classifier")

    def get_classifier(self) -> ContentClassifier | None:
        value = self.bonds.get("content-classifier")
        if value is None or isinstance(value, ContentClassifier):
            return value
        raise TypeError("The content-classifier bond must implement ContentClassifier")

    def require_classifier(self) -> ContentClassifier:
        classifier = self.get_classifier()
        if classifier is None:
            raise LookupError("Bond a content classifier first")
        return classifier
