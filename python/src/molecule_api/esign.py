"""Application-scoped electronic signature requests and verified events."""

from collections.abc import Mapping, Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "esign"
type SignerStatus = Literal["pending", "signed", "declined", "expired"]
type SignatureRequestStatus = Literal[
    "awaiting_signatures", "signed", "declined", "cancelled", "expired"
]
type EsignWebhookEventType = Literal[
    "signature_request_signed",
    "signature_request_all_signed",
    "signature_request_declined",
    "signature_request_cancelled",
    "signature_request_expired",
    "unknown",
]
type EsignWebhookHeaders = Mapping[str, str | Sequence[str] | None]


class Signer(TypedDict):
    name: str
    email: str
    role: NotRequired[str]


class SignerWithStatus(Signer):
    status: SignerStatus
    signedAt: NotRequired[str]


class UrlDocument(TypedDict):
    url: str
    filename: NotRequired[str]


class TemplateDocument(TypedDict):
    templateId: str
    prefill: NotRequired[dict[str, str | int | float | bool]]


type EsignDocument = bytes | UrlDocument | TemplateDocument


class CreateSignatureRequestInput(TypedDict):
    title: str
    signers: list[Signer]
    document: EsignDocument
    ccs: NotRequired[list[str]]
    message: NotRequired[str]


class SignatureRequest(TypedDict):
    id: str
    status: SignatureRequestStatus
    signers: list[SignerWithStatus]
    signedAt: NotRequired[str]


class EsignWebhookEvent(TypedDict):
    type: EsignWebhookEventType
    signatureRequestId: str
    signerEmail: NotRequired[str]
    raw: object


@runtime_checkable
class EsignProvider(Protocol):
    async def create_signature_request(
        self, options: CreateSignatureRequestInput
    ) -> SignatureRequest: ...
    async def get_signature_request(
        self, signature_request_id: str
    ) -> SignatureRequest: ...
    async def cancel_signature_request(self, signature_request_id: str) -> None: ...
    async def get_signed_document(self, signature_request_id: str) -> bytes: ...
    async def process_webhook(
        self, headers: EsignWebhookHeaders, body: object
    ) -> EsignWebhookEvent: ...


class Esign:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: EsignProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> EsignProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, EsignProvider):
            raise TypeError("The esign bond must implement EsignProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def create_signature_request(
        self, options: CreateSignatureRequestInput
    ) -> SignatureRequest:
        return await self.get_provider().create_signature_request(options)

    async def get_signature_request(
        self, signature_request_id: str
    ) -> SignatureRequest:
        return await self.get_provider().get_signature_request(signature_request_id)

    async def cancel_signature_request(self, signature_request_id: str) -> None:
        await self.get_provider().cancel_signature_request(signature_request_id)

    async def get_signed_document(self, signature_request_id: str) -> bytes:
        return await self.get_provider().get_signed_document(signature_request_id)

    async def process_webhook(
        self, headers: EsignWebhookHeaders, body: object
    ) -> EsignWebhookEvent:
        return await self.get_provider().process_webhook(headers, body)
