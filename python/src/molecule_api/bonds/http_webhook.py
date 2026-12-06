"""Signed HTTP delivery with stable delivery identifiers and retries."""

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.bonds.webhook_delivery import (
    DeliveryStore,
    Recorded,
    Registered,
    WebhookTransport,
    result,
)
from molecule_api.webhook import DeliveryResult, WebhookDelivery


class HttpWebhooks(DeliveryStore):
    def __init__(
        self,
        *,
        timeout: float = 30,
        retry_count: int = 3,
        retry_delay: float = 1,
        signature_header: str = "x-webhook-signature",
        transport: WebhookTransport | None = None,
    ) -> None:
        super().__init__(
            retries=retry_count,
            timeout=timeout,
            signature_header=signature_header,
            transport=transport,
        )
        self._retry_delay = retry_delay

    async def _deliver(
        self, registration: Registered, event: str, payload: object, key: str
    ) -> DeliveryResult:
        message = WebhookDelivery(
            str(uuid4()),
            registration.public.id,
            event,
            payload,
            0,
            False,
            0,
            datetime.now(UTC),
        )
        delivery = await self.attempt(registration, message, key)
        self.deliveries[delivery.id] = Recorded(delivery, key)
        return result(delivery)

    async def _with_retries(
        self, registration: Registered, event: str, payload: object
    ) -> DeliveryResult:
        key = str(uuid4())
        delivery = await self._deliver(registration, event, payload, key)
        for _ in range(registration.retries):
            if delivery["success"]:
                break
            await asyncio.sleep(self._retry_delay)
            delivery = await self._deliver(registration, event, payload, key)
        return delivery

    async def dispatch(self, event: str, payload: object) -> list[DeliveryResult]:
        content = deepcopy(payload)
        return list(
            await asyncio.gather(
                *(
                    self._with_retries(registration, event, content)
                    for registration in self.matching(event)
                )
            )
        )

    async def retry(self, delivery_id: str) -> DeliveryResult:
        original, registration = self.previous(delivery_id)
        return await self._deliver(
            registration,
            original.delivery.event,
            original.delivery.payload,
            original.key,
        )
