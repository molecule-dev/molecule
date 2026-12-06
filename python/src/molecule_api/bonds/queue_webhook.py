"""Asynchronous in-process webhook delivery with bounded worker concurrency."""

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.bonds.webhook_delivery import (
    DeliveryStore,
    Recorded,
    Registered,
    WebhookTransport,
)
from molecule_api.webhook import DeliveryResult, WebhookDelivery


class QueuedWebhooks(DeliveryStore):
    def __init__(
        self,
        *,
        timeout: float = 30,
        max_retries: int = 5,
        base_delay: float = 1,
        max_delay: float = 60,
        concurrency: int = 10,
        signature_header: str = "x-webhook-signature",
        transport: WebhookTransport | None = None,
    ) -> None:
        super().__init__(
            retries=max_retries,
            timeout=timeout,
            signature_header=signature_header,
            transport=transport,
        )
        self._concurrency = max(1, concurrency)
        self._base_delay = max(0, base_delay)
        self._max_delay = max(0, max_delay)
        self._pending: asyncio.Queue[WebhookDelivery] = asyncio.Queue()
        self._workers: list[asyncio.Task[None]] = []
        self._closed = False

    def _enqueue(
        self, registration: Registered, event: str, payload: object
    ) -> DeliveryResult:
        if self._closed:
            raise RuntimeError("The webhook queue is closed.")
        item = WebhookDelivery(
            str(uuid4()),
            registration.public.id,
            event,
            payload,
            0,
            False,
            0,
            datetime.now(UTC),
        )
        self._pending.put_nowait(item)
        if not self._workers:
            self._workers = [
                asyncio.create_task(self._worker()) for _ in range(self._concurrency)
            ]
        return {
            "webhookId": item.webhook_id,
            "deliveryId": item.id,
            "status": 202,
            "success": True,
            "duration": 0,
        }

    async def dispatch(self, event: str, payload: object) -> list[DeliveryResult]:
        content = deepcopy(payload)
        return [
            self._enqueue(registration, event, content)
            for registration in self.matching(event)
        ]

    async def retry(self, delivery_id: str) -> DeliveryResult:
        original, registration = self.previous(delivery_id)
        return self._enqueue(
            registration, original.delivery.event, original.delivery.payload
        )

    async def _worker(self) -> None:
        while True:
            item = await self._pending.get()
            try:
                registration = self.registrations.get(item.webhook_id)
                if registration is not None:
                    item = await self._deliver(registration, item)
                self.deliveries[item.id] = Recorded(item, item.id)
            finally:
                self._pending.task_done()

    async def _deliver(
        self, registration: Registered, item: WebhookDelivery
    ) -> WebhookDelivery:
        delivery = await self.attempt(registration, item, item.id)
        delay = min(self._base_delay, self._max_delay)
        for _ in range(registration.retries):
            if delivery.success or item.webhook_id not in self.registrations:
                break
            await asyncio.sleep(delay)
            if item.webhook_id not in self.registrations:
                break
            delivery = await self.attempt(registration, item, item.id)
            delay = min(delay * 2, self._max_delay)
        return delivery

    async def drain(self) -> None:
        """Wait for all accepted in-process deliveries to settle."""
        await self._pending.join()

    async def close(self) -> None:
        self._closed = True
        for worker in self._workers:
            worker.cancel()
        await asyncio.gather(*self._workers, return_exceptions=True)
        while not self._pending.empty():
            self._pending.get_nowait()
            self._pending.task_done()
        await super().close()
