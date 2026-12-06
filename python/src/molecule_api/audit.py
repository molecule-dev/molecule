"""Provider-independent audit recording, paging, and export."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "audit"
type AuditExportFormat = Literal["json", "csv"]


class AuditEntry(TypedDict):
    actor: str
    action: str
    resource: str
    resourceId: NotRequired[str]
    details: NotRequired[dict[str, object]]
    ip: NotRequired[str]
    userAgent: NotRequired[str]


class AuditRecord(AuditEntry):
    id: str
    timestamp: datetime


class AuditQuery(TypedDict, total=False):
    actor: str
    action: str
    resource: str
    resourceId: str
    startDate: datetime
    endDate: datetime
    page: int
    perPage: int


class AuditPage(TypedDict):
    data: list[AuditRecord]
    total: int
    page: int
    perPage: int
    totalPages: int


@runtime_checkable
class AuditProvider(Protocol):
    async def log(self, entry: AuditEntry) -> None: ...
    async def query(self, options: AuditQuery) -> AuditPage: ...
    async def export(self, options: AuditQuery, format: AuditExportFormat) -> bytes: ...


class Audit:
    """Resolve audit operations through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AuditProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> AuditProvider:
        return self.bonds.require(BOND_TYPE, as_type=AuditProvider)

    async def log(self, entry: AuditEntry) -> None:
        await self.get_provider().log(entry)

    async def query(self, options: AuditQuery) -> AuditPage:
        return await self.get_provider().query(options)

    async def audit_export(
        self, options: AuditQuery, format: AuditExportFormat
    ) -> bytes:
        return await self.get_provider().export(options, format)
