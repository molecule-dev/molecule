"""Shared storage and signing for direct and queued delivery."""

from __future__ import annotations

import hmac
import json
import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from time import monotonic
from typing import Protocol
from uuid import uuid4

from molecule_api.bonds.webhook_transport import PublicWebhookTransport
from molecule_api.webhook import (
    DeliveryResult,
    Pagination,
    WebhookDelivery,
    WebhookOptions,
    WebhookRegistration,
)

logger = logging.getLogger(__name__)


class WebhookTransport(Protocol):
    async def post(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> int: ...
    async def close(self) -> None: ...


@dataclass(frozen=True)
class Registered:
    public: WebhookRegistration
    retries: int
    headers: Mapping[str, str] = field(repr=False)


@dataclass(frozen=True)
class Recorded:
    delivery: WebhookDelivery
    key: str


def result(delivery: WebhookDelivery) -> DeliveryResult:
    return {
        "webhookId": delivery.webhook_id,
        "deliveryId": delivery.id,
        "status": delivery.status,
        "success": delivery.success,
        "duration": delivery.duration,
    }


class DeliveryStore:
    def __init__(
        self,
        *,
        retries: int,
        timeout: float,
        signature_header: str,
        transport: WebhookTransport | None,
    ) -> None:
        self._default_retries = retries
        self.timeout = timeout
        self.signature_header = signature_header.lower()
        if self.signature_header in {
            "host",
            "content-length",
            "transfer-encoding",
            "content-type",
            "x-webhook-event",
            "x-webhook-delivery-id",
        }:
            raise ValueError("The signature header must use a distinct name.")
        self.transport = (
            transport if transport is not None else PublicWebhookTransport()
        )
        self.registrations: dict[str, Registered] = {}
        self.deliveries: dict[str, Recorded] = {}

    async def register(
        self, url: str, events: Sequence[str], options: WebhookOptions | None = None
    ) -> WebhookRegistration:
        options = options or {}
        registration = WebhookRegistration(
            id=str(uuid4()),
            url=url,
            events=tuple(events),
            secret=options.get("secret", str(uuid4())),
            active=True,
            created_at=datetime.now(UTC),
        )
        reserved = {
            "host",
            "content-length",
            "transfer-encoding",
            "content-type",
            "x-webhook-event",
            "x-webhook-delivery-id",
            self.signature_header,
        }
        headers = {
            name.lower(): value
            for name, value in options.get("headers", {}).items()
            if name.lower() not in reserved
        }
        self.registrations[registration.id] = Registered(
            registration, options.get("retryCount", self._default_retries), headers
        )
        return registration

    async def unregister(self, webhook_id: str) -> None:
        if self.registrations.pop(webhook_id, None) is None:
            raise LookupError(f"Webhook {webhook_id!r} does not exist.")

    async def list(self) -> list[WebhookRegistration]:
        return [entry.public for entry in self.registrations.values()]

    async def get_delivery_log(
        self, webhook_id: str, options: Pagination | None = None
    ) -> list[WebhookDelivery]:
        options = options or {}
        offset, limit = options.get("offset", 0), options.get("limit", 50)
        items = sorted(
            (
                entry.delivery
                for entry in self.deliveries.values()
                if entry.delivery.webhook_id == webhook_id
            ),
            key=lambda delivery: delivery.created_at,
            reverse=True,
        )
        return items[offset : offset + limit]

    def matching(self, event: str) -> list[Registered]:
        return [
            entry
            for entry in self.registrations.values()
            if entry.public.active and event in entry.public.events
        ]

    def previous(self, delivery_id: str) -> tuple[Recorded, Registered]:
        original = self.deliveries.get(delivery_id)
        if original is None:
            raise LookupError(f"Delivery {delivery_id!r} does not exist.")
        registration = self.registrations.get(original.delivery.webhook_id)
        if registration is None:
            raise LookupError(
                f"Webhook {original.delivery.webhook_id!r} no longer exists."
            )
        return original, registration

    async def attempt(
        self, registration: Registered, delivery: WebhookDelivery, key: str
    ) -> WebhookDelivery:
        status = 0
        started = monotonic()
        try:
            body = json.dumps(
                delivery.payload,
                ensure_ascii=False,
                allow_nan=False,
                separators=(",", ":"),
            ).encode()
            signature = hmac.new(
                registration.public.secret.encode(), body, "sha256"
            ).hexdigest()
            headers = {
                **registration.headers,
                "content-type": "application/json",
                "x-webhook-event": delivery.event,
                "x-webhook-delivery-id": key,
                self.signature_header: signature,
            }
            status = await self.transport.post(
                registration.public.url, body, headers, self.timeout
            )
        except Exception as error:  # noqa: BLE001 - record an unavailable delivery without disclosing input data
            logger.warning("Webhook delivery failed (%s).", type(error).__name__)
        return replace(
            delivery,
            status=status,
            success=200 <= status < 300,
            duration=round((monotonic() - started) * 1000),
        )

    async def close(self) -> None:
        await self.transport.close()
