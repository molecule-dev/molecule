"""Capture webhook dispatches as activity and optionally forward delivery."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.activity import Activity, ActivityStatus
from molecule_api.webhook import (
    DeliveryResult,
    Pagination,
    WebhookDelivery,
    WebhookOptions,
    WebhookProvider,
    WebhookRegistration,
)


class WebhookCapture:
    """Intercept dispatches or record the outcome of an actual provider."""

    def __init__(
        self,
        forward: WebhookProvider | None = None,
        *,
        activity: Activity | None = None,
    ) -> None:
        self._forward = forward
        self._activity = activity

    def set_default_activity(self, activity: Activity) -> None:
        if self._activity is None:
            self._activity = activity

    async def register(
        self, url: str, events: Sequence[str], options: WebhookOptions | None = None
    ) -> WebhookRegistration:
        if self._forward is not None:
            return await self._forward.register(url, events, options)
        return WebhookRegistration(
            id=f"captured-{uuid4()}",
            url=url,
            events=tuple(events),
            secret=(options or {}).get("secret", ""),
            active=True,
            created_at=datetime.now(UTC),
        )

    async def unregister(self, webhook_id: str) -> None:
        if self._forward is not None:
            await self._forward.unregister(webhook_id)

    async def dispatch(self, event: str, payload: object) -> list[DeliveryResult]:
        event_id = str(uuid4())
        status: ActivityStatus = "captured"
        if self._forward is None:
            results: list[DeliveryResult] = [
                {
                    "webhookId": f"captured-{event_id}",
                    "deliveryId": f"captured-{uuid4()}",
                    "status": 200,
                    "success": True,
                    "duration": 0,
                }
            ]
        else:
            try:
                results = await self._forward.dispatch(event, payload)
                status = "sent"
            except Exception as error:
                await self._record(
                    event_id, event, payload, "failed", {"error": type(error).__name__}
                )
                raise
        await self._record(event_id, event, payload, status, results)
        return results

    async def _record(
        self,
        event_id: str,
        event: str,
        payload: object,
        status: ActivityStatus,
        result: object,
    ) -> None:
        if self._activity is not None:
            await self._activity.record(
                {
                    "id": event_id,
                    "type": "webhook",
                    "status": status,
                    "recipient": event,
                    "summary": f"Webhook dispatch: {event}",
                    "payload": {"event": event, "payload": payload},
                    "result": result,
                    "timestamp": datetime.now(UTC)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z"),
                }
            )

    async def list(self) -> list[WebhookRegistration]:
        return await self._forward.list() if self._forward is not None else []

    async def get_delivery_log(
        self, webhook_id: str, options: Pagination | None = None
    ) -> list[WebhookDelivery]:
        if self._forward is None:
            return []
        return await self._forward.get_delivery_log(webhook_id, options)

    async def retry(self, delivery_id: str) -> DeliveryResult:
        if self._forward is not None:
            return await self._forward.retry(delivery_id)
        return {
            "webhookId": f"captured-{uuid4()}",
            "deliveryId": delivery_id,
            "status": 200,
            "success": True,
            "duration": 0,
        }
