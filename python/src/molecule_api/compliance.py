"""Application-scoped user data export, consent, and erasure contract."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type ExportFormat = Literal["json", "csv"]
type DataCategory = Literal[
    "profile",
    "activity",
    "preferences",
    "communications",
    "billing",
    "analytics",
    "content",
    "authentication",
]
type LegalBasis = Literal[
    "consent",
    "contract",
    "legal_obligation",
    "vital_interests",
    "public_task",
    "legitimate_interests",
]
type DeletionStatus = Literal[
    "pending", "in_progress", "completed", "failed", "partial"
]
_BOND = "compliance"


class ComplianceConfig(TypedDict, total=False):
    retentionDays: int
    autoPurge: bool
    categories: list[DataCategory]


class UserDataExport(TypedDict):
    userId: str
    exportedAt: datetime
    format: ExportFormat
    data: dict[str, object]
    categories: list[DataCategory]


class DeletionOptions(TypedDict, total=False):
    categories: list[DataCategory]
    retainLegalObligations: bool
    reason: str


class DeletionResult(TypedDict):
    userId: str
    status: DeletionStatus
    deletedCategories: list[DataCategory]
    retainedCategories: list[DataCategory]
    requestedAt: datetime
    completedAt: NotRequired[datetime]


class ConsentUpdate(TypedDict):
    purpose: str
    granted: bool
    legalBasis: NotRequired[LegalBasis]


class ConsentEntry(ConsentUpdate):
    updatedAt: datetime


class ConsentRecord(TypedDict):
    userId: str
    consents: list[ConsentEntry]
    updatedAt: datetime


class ProcessingLogEntry(TypedDict):
    id: str
    userId: str
    activity: str
    category: DataCategory
    legalBasis: LegalBasis
    processor: str
    timestamp: datetime
    details: NotRequired[dict[str, object]]


@runtime_checkable
class ComplianceProvider(Protocol):
    async def export_user_data(
        self, user_id: str, format: ExportFormat = "json"
    ) -> UserDataExport: ...

    async def delete_user_data(
        self, user_id: str, options: DeletionOptions | None = None
    ) -> DeletionResult: ...

    async def get_consent(self, user_id: str) -> ConsentRecord: ...

    async def set_consent(self, user_id: str, consent: ConsentUpdate) -> None: ...

    async def get_data_processing_log(
        self, user_id: str
    ) -> list[ProcessingLogEntry]: ...


class Compliance:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: ComplianceProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> ComplianceProvider:
        try:
            provider: object = self._bonds.require(_BOND)
        except LookupError as error:
            raise LookupError("Compliance provider is not configured.") from error
        if not isinstance(provider, ComplianceProvider):
            raise TypeError("The compliance bond must implement ComplianceProvider.")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def export_user_data(
        self, user_id: str, format: ExportFormat = "json"
    ) -> UserDataExport:
        return await self.get_provider().export_user_data(user_id, format)

    async def delete_user_data(
        self, user_id: str, options: DeletionOptions | None = None
    ) -> DeletionResult:
        return await self.get_provider().delete_user_data(user_id, options)

    async def get_consent(self, user_id: str) -> ConsentRecord:
        return await self.get_provider().get_consent(user_id)

    async def set_consent(self, user_id: str, consent: ConsentUpdate) -> None:
        await self.get_provider().set_consent(user_id, consent)

    async def get_data_processing_log(self, user_id: str) -> list[ProcessingLogEntry]:
        return await self.get_provider().get_data_processing_log(user_id)
