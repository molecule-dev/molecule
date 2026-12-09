"""Dropbox Sign request, document download, and authenticated callback bond."""

import hmac
import json
import os
import re
from base64 import b64encode
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Self, cast

import httpx

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.esign import (
    CreateSignatureRequestInput,
    EsignWebhookEvent,
    EsignWebhookEventType,
    EsignWebhookHeaders,
    SignatureRequest,
    SignatureRequestStatus,
    SignerStatus,
    SignerWithStatus,
    TemplateDocument,
    UrlDocument,
)

_SIGNATURE = re.compile(r"[a-fA-F0-9]{64}")
_WEBHOOK_TYPES: dict[str, EsignWebhookEventType] = {
    "signature_request_signed": "signature_request_signed",
    "signature_request_all_signed": "signature_request_all_signed",
    "signature_request_declined": "signature_request_declined",
    "signature_request_canceled": "signature_request_cancelled",
    "signature_request_cancelled": "signature_request_cancelled",
    "signature_request_expired": "signature_request_expired",
}
_SIGNER_STATUS: dict[str, SignerStatus] = {
    "signed": "signed",
    "declined": "declined",
    "on_hold": "declined",
    "expired": "expired",
}
_REQUEST_PATH = "/signature_request"
_MAX_DOCUMENT_BYTES = 128 * 1024 * 1024


def _signatures(raw: Mapping[str, object]) -> list[Mapping[str, object]]:
    signatures = raw.get("signatures")
    return (
        [entry for entry in signatures if isinstance(entry, Mapping)]
        if isinstance(signatures, list)
        else []
    )


def _stamp(value: object) -> str | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        return (
            datetime.fromtimestamp(value, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, OverflowError, OSError):
        return None


def _normalize(raw: Mapping[str, object]) -> SignatureRequest:
    identifier = as_text(raw.get("signature_request_id"))
    if not identifier:
        raise VendorError(
            "UPSTREAM_ERROR", "Dropbox Sign returned a request without an identifier."
        )
    signers: list[SignerWithStatus] = []
    for row in _signatures(raw):
        signer: SignerWithStatus = {
            "name": as_text(row.get("signer_name")),
            "email": as_text(row.get("signer_email_address")),
            "status": _SIGNER_STATUS.get(as_text(row.get("status_code")), "pending"),
        }
        if role := as_text(row.get("signer_role")):
            signer["role"] = role
        if stamp := _stamp(row.get("signed_at")):
            signer["signedAt"] = stamp
        signers.append(signer)
    status: SignatureRequestStatus = "awaiting_signatures"
    if raw.get("is_declined"):
        status = "declined"
    elif raw.get("is_complete"):
        status = "signed"
    elif raw.get("has_error"):
        status = "cancelled"
    result: SignatureRequest = {"id": identifier, "status": status, "signers": signers}
    if status == "signed" and (
        completed := max(
            (signer["signedAt"] for signer in signers if "signedAt" in signer),
            default=None,
        )
    ):
        result["signedAt"] = completed
    return result


class HelloSign:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        self._key = api_key
        self._http = AccountHttp(
            base_url
            or os.getenv("HELLOSIGN_API_URL")
            or "https://api.hellosign.com/v3",
            timeout_ms,
            "Dropbox Sign",
        )

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._http.close()

    def _api_key(self) -> str:
        key = self._key if self._key is not None else os.getenv("HELLOSIGN_API_KEY")
        if not key:
            raise ValueError("Configure HELLOSIGN_API_KEY for Dropbox Sign.")
        return key

    def _headers(self, content_type: str | None = None) -> dict[str, str]:
        headers = {
            "Authorization": "Basic "
            + b64encode((self._api_key() + ":").encode()).decode("ascii")
        }
        if content_type:
            headers["Content-Type"] = content_type
        return headers

    async def create_signature_request(
        self, options: CreateSignatureRequestInput
    ) -> SignatureRequest:
        document = options["document"]
        path = _REQUEST_PATH + "/send"
        title = options["title"]
        if isinstance(document, bytes):
            form = {"title": title, "subject": title}
            if message := options.get("message"):
                form["message"] = message
            for index, signer in enumerate(options["signers"]):
                form[f"signers[{index}][name]"] = signer["name"]
                form[f"signers[{index}][email_address]"] = signer["email"]
                if role := signer.get("role"):
                    form[f"signers[{index}][role]"] = role
            for index, cc in enumerate(options.get("ccs", [])):
                form[f"cc_email_addresses[{index}]"] = cc
            multipart = httpx.Request(
                "POST",
                "https://api.hellosign.com",
                data=form,
                files={
                    "file[0]": ("document.pdf", document, "application/octet-stream")
                },
            )
            body, content_type = multipart.read(), multipart.headers["Content-Type"]
        else:
            template = "templateId" in document
            signers = []
            for index, signer in enumerate(options["signers"]):
                entry = {"name": signer["name"], "email_address": signer["email"]}
                if role := signer.get("role"):
                    entry["role"] = role
                elif template:
                    entry["role"] = f"Signer {index + 1}"
                signers.append(entry)
            payload: dict[str, object] = {
                "title": title,
                "subject": title,
                "signers": signers,
            }
            if "message" in options:
                payload["message"] = options["message"]
            if "ccs" in options:
                payload["cc_email_addresses"] = options["ccs"]
            if "templateId" in document:
                template_document = cast(TemplateDocument, document)
                path = _REQUEST_PATH + "/send_with_template"
                payload["template_ids"] = [template_document["templateId"]]
                if "prefill" in template_document:
                    payload["custom_fields"] = [
                        {"name": name, "value": value}
                        for name, value in template_document["prefill"].items()
                    ]
            else:
                payload["file_url"] = [cast(UrlDocument, document)["url"]]
            body, content_type = encode_payload(payload), "application/json"
        response = await self._http.json(
            "POST", path, self._headers(content_type), body
        )
        return _normalize(object_data(response.get("signature_request")))

    async def get_signature_request(
        self, signature_request_id: str
    ) -> SignatureRequest:
        response = await self._http.json(
            "GET",
            f"{_REQUEST_PATH}/{path_segment(signature_request_id)}",
            self._headers(),
        )
        return _normalize(object_data(response.get("signature_request")))

    async def cancel_signature_request(self, signature_request_id: str) -> None:
        await self._http.send(
            "POST",
            f"{_REQUEST_PATH}/cancel/{path_segment(signature_request_id)}",
            self._headers(),
            limit=0,
        )

    async def get_signed_document(self, signature_request_id: str) -> bytes:
        return await self._http.send(
            "GET",
            f"{_REQUEST_PATH}/files/{path_segment(signature_request_id)}?file_type=pdf",
            self._headers(),
            limit=_MAX_DOCUMENT_BYTES,
        )

    async def process_webhook(
        self, headers: EsignWebhookHeaders, body: object
    ) -> EsignWebhookEvent:
        key = self._api_key()
        if not isinstance(body, Mapping):
            raise TypeError("Dropbox Sign webhook body is not an object.")
        if isinstance(wrapped := body.get("json"), str):
            try:
                body = json.loads(wrapped)
            except (ValueError, RecursionError):
                raise ValueError(
                    "Dropbox Sign webhook did not contain valid JSON."
                ) from None
        payload = object_data(body)
        event = object_data(payload.get("event"))
        timestamp, kind, digest = (
            str(event.get("event_time") or ""),
            as_text(event.get("event_type")),
            as_text(event.get("event_hash")),
        )
        if not timestamp or not kind or not _SIGNATURE.fullmatch(digest):
            raise ValueError(
                "Dropbox Sign webhook is missing signature fields or the signature is malformed."
            )
        expected = hmac.digest(key.encode(), (timestamp + kind).encode(), "sha256")
        if not hmac.compare_digest(expected, bytes.fromhex(digest)):
            raise ValueError("Dropbox Sign webhook signature verification failed.")
        request = object_data(payload.get("signature_request"))
        result: EsignWebhookEvent = {
            "type": _WEBHOOK_TYPES.get(kind, "unknown"),
            "signatureRequestId": as_text(request.get("signature_request_id")),
            "raw": payload,
        }
        signers = _signatures(request)
        if object_data(event.get("event_metadata")).get("related_signature_id"):
            signer = next(
                (
                    row
                    for row in signers
                    if row.get("status_code") in ("signed", "declined")
                ),
                {},
            )
        else:
            signer = signers[0] if signers else {}
        if email := as_text(signer.get("signer_email_address")):
            result["signerEmail"] = email
        return result
