"""In-memory consent and processing records with app-owned collector hooks."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.compliance import (
    ConsentEntry,
    ConsentRecord,
    ConsentUpdate,
    DataCategory,
    DeletionOptions,
    DeletionResult,
    DeletionStatus,
    ExportFormat,
    LegalBasis,
    ProcessingLogEntry,
    UserDataExport,
)

ALL_CATEGORIES: tuple[DataCategory, ...] = (
    "profile",
    "activity",
    "preferences",
    "communications",
    "billing",
    "analytics",
    "content",
    "authentication",
)


@dataclass(frozen=True)
class DataCollector:
    category: DataCategory
    collect: Callable[[str], Awaitable[object]]
    delete: Callable[[str], Awaitable[None]] | None = None


@dataclass(frozen=True)
class GDPRConfig:
    categories: tuple[DataCategory, ...] = ALL_CATEGORIES
    legal_obligation_categories: tuple[DataCategory, ...] = ("billing",)
    default_legal_basis: LegalBasis = "consent"
    data_collectors: tuple[DataCollector, ...] = ()
    retention_days: int = 365
    auto_purge: bool = False


class GDPRCompliance:
    def __init__(self, config: GDPRConfig | None = None) -> None:
        self.config = config or GDPRConfig()
        self._consents: dict[str, dict[str, ConsentEntry]] = {}
        self._log: dict[str, list[ProcessingLogEntry]] = {}

    def _record(self, user_id: str, activity: str, category: DataCategory) -> None:
        self._log.setdefault(user_id, []).append(
            {
                "id": uuid4().hex,
                "userId": user_id,
                "activity": activity,
                "category": category,
                "legalBasis": self.config.default_legal_basis,
                "processor": "gdpr-compliance-provider",
                "timestamp": datetime.now(UTC),
            }
        )

    async def export_user_data(
        self, user_id: str, format: ExportFormat = "json"
    ) -> UserDataExport:
        categories = [
            category
            for category in self.config.categories
            if category in ALL_CATEGORIES
        ]
        data: dict[str, object] = {}
        for collector in self.config.data_collectors:
            if collector.category in categories:
                data[collector.category] = await collector.collect(user_id)
        if user_id in self._consents:
            data["consents"] = (await self.get_consent(user_id))["consents"]
        self._record(user_id, "data_export", "profile")
        return {
            "userId": user_id,
            "exportedAt": datetime.now(UTC),
            "format": format,
            "data": data,
            "categories": categories,
        }

    async def delete_user_data(
        self, user_id: str, options: DeletionOptions | None = None
    ) -> DeletionResult:
        options = options or {}
        requested = options.get("categories", list(self.config.categories))
        retain_legal = options.get("retainLegalObligations", True)
        deleted: list[DataCategory] = []
        retained: list[DataCategory] = []
        skipped: list[DataCategory] = []
        for category in requested:
            if retain_legal and category in self.config.legal_obligation_categories:
                retained.append(category)
                continue
            hooks = [
                collector.delete
                for collector in self.config.data_collectors
                if collector.category == category and collector.delete is not None
            ]
            for delete in hooks:
                await delete(user_id)
            (deleted if hooks else skipped).append(category)

        status: DeletionStatus = "completed"
        if skipped:
            status = "partial" if deleted else "failed"
        elif retained and not deleted:
            status = "partial"
        if deleted:
            self._record(user_id, "data_deletion", deleted[0])
        result: DeletionResult = {
            "userId": user_id,
            "status": status,
            "deletedCategories": deleted,
            "retainedCategories": retained,
            "requestedAt": datetime.now(UTC),
        }
        if status != "failed":
            result["completedAt"] = datetime.now(UTC)

        erased_or_skipped = set(deleted + skipped)
        if erased_or_skipped.intersection(("profile", "preferences")):
            consents = self._consents.pop(user_id, {})
            if retained:
                legally_required = {
                    key: entry
                    for key, entry in consents.items()
                    if entry.get("legalBasis") == "legal_obligation"
                }
                if legally_required:
                    self._consents[user_id] = legally_required
        return result

    async def get_consent(self, user_id: str) -> ConsentRecord:
        consents = [entry.copy() for entry in self._consents.get(user_id, {}).values()]
        updated = max(
            (entry["updatedAt"] for entry in consents), default=datetime.now(UTC)
        )
        return {"userId": user_id, "consents": consents, "updatedAt": updated}

    async def set_consent(self, user_id: str, consent: ConsentUpdate) -> None:
        entry: ConsentEntry = {
            "purpose": consent["purpose"],
            "granted": consent["granted"],
            "updatedAt": datetime.now(UTC),
        }
        if "legalBasis" in consent:
            entry["legalBasis"] = consent["legalBasis"]
        self._consents.setdefault(user_id, {})[entry["purpose"]] = entry
        self._record(
            user_id,
            "consent_granted" if consent["granted"] else "consent_revoked",
            "preferences",
        )

    async def get_data_processing_log(self, user_id: str) -> list[ProcessingLogEntry]:
        return [entry.copy() for entry in self._log.get(user_id, ())]
