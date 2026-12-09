"""Capture push delivery without recording subscription capabilities."""

import os
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import uuid4

from molecule_api.activity import Activity, ActivityEvent, ActivityStatus
from molecule_api.bonds.structured_logging import safe_value
from molecule_api.push_notifications import (
    NotificationPayload,
    PushNotificationProvider,
    PushSubscription,
    SendManyResult,
    SendOptions,
    SendResult,
    VapidConfig,
    VapidKeys,
    send_batch,
)


class PushCapture:
    def __init__(
        self,
        forward: PushNotificationProvider | None = None,
        *,
        activity: Activity | None = None,
    ) -> None:
        self._forward = forward
        self._activity = activity

    def set_default_activity(self, activity: Activity) -> None:
        if self._activity is None:
            self._activity = activity

    def configure(self, config: VapidConfig | None = None) -> None:
        if self._forward is not None:
            self._forward.configure(config)

    async def send(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> SendResult:
        if self._forward is None:
            result: SendResult = {"statusCode": 201, "headers": {}, "body": ""}
            await self._record(
                subscription, payload, options, "captured", {"statusCode": 201}
            )
            return result
        try:
            result = await self._forward.send(subscription, payload, options)
        except Exception as error:
            await self._record(
                subscription,
                payload,
                options,
                "failed",
                {"error": type(error).__name__},
            )
            raise
        await self._record(
            subscription, payload, options, "sent", {"statusCode": result["statusCode"]}
        )
        return result

    async def _record(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None,
        status: ActivityStatus,
        result: Mapping[str, object],
    ) -> None:
        if self._activity is None:
            return
        try:
            host = urlsplit(subscription["endpoint"]).hostname
        except ValueError:
            host = None
        details = {"payload": safe_value(payload)}
        if options is not None:
            details["options"] = safe_value(options)
        event: ActivityEvent = {
            "id": str(uuid4()),
            "type": "push",
            "status": status,
            "timestamp": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "summary": payload["title"],
            "payload": details,
            "result": result,
        }
        if host:
            event["recipient"] = host
        await self._activity.record(event)

    async def send_many(
        self,
        subscriptions: Sequence[PushSubscription],
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> list[SendManyResult]:
        return await send_batch(
            self.send, subscriptions, payload, options, sequential=True
        )

    def generate_vapid_keys(self) -> VapidKeys:
        if self._forward is None:
            raise RuntimeError("Intercept-only push capture cannot generate VAPID keys")
        return self._forward.generate_vapid_keys()

    def get_public_key(self) -> str | None:
        public_key = (
            self._forward.get_public_key() if self._forward is not None else None
        )
        return os.getenv("VAPID_PUBLIC_KEY") if public_key is None else public_key

    async def fetch_public_key(self) -> str | None:
        if callable(fetch := getattr(self._forward, "fetch_public_key", None)):
            return await fetch()
        return self.get_public_key()
