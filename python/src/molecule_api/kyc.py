"""Application-scoped identity verification and verified webhook events."""

from collections.abc import Mapping, Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "kyc"
type KycVerificationType = Literal["document", "id_number", "address"]
type KycStatus = Literal[
    "pending", "requires_input", "processing", "verified", "canceled"
]
type KycWebhookEventType = Literal[
    "verification.verified", "verification.requires_input", "verification.canceled"
]
type KycWebhookHeaders = Mapping[str, str | Sequence[str] | None]


class CreateKycSessionOptions(TypedDict):
    userId: str
    type: KycVerificationType
    returnUrl: NotRequired[str]
    metadata: NotRequired[dict[str, str]]


class KycSession(TypedDict):
    sessionId: str
    url: str | None
    expiresAt: NotRequired[int]


class KycSessionStatus(TypedDict):
    sessionId: str
    status: KycStatus
    type: NotRequired[KycVerificationType]
    lastErrorCode: NotRequired[str]
    lastErrorReason: NotRequired[str]


class KycWebhookEvent(TypedDict):
    type: KycWebhookEventType
    sessionId: str
    userId: NotRequired[str]
    verificationType: NotRequired[KycVerificationType]
    metadata: NotRequired[dict[str, str]]
    lastErrorCode: NotRequired[str]
    lastErrorReason: NotRequired[str]
    raw: NotRequired[dict[str, object]]


@runtime_checkable
class KycProvider(Protocol):
    async def create_verification_session(
        self, options: CreateKycSessionOptions
    ) -> KycSession: ...
    async def get_verification_status(self, session_id: str) -> KycSessionStatus: ...
    async def cancel_verification_session(
        self, session_id: str
    ) -> KycSessionStatus: ...
    async def process_webhook(
        self, headers: KycWebhookHeaders, body: str | bytes
    ) -> KycWebhookEvent: ...


class Kyc:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: KycProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> KycProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, KycProvider):
            raise TypeError("The kyc bond must implement KycProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def create_verification_session(
        self, options: CreateKycSessionOptions
    ) -> KycSession:
        return await self.get_provider().create_verification_session(options)

    async def get_verification_status(self, session_id: str) -> KycSessionStatus:
        return await self.get_provider().get_verification_status(session_id)

    async def cancel_verification_session(self, session_id: str) -> KycSessionStatus:
        return await self.get_provider().cancel_verification_session(session_id)

    async def process_webhook(
        self, headers: KycWebhookHeaders, body: str | bytes
    ) -> KycWebhookEvent:
        return await self.get_provider().process_webhook(headers, body)
