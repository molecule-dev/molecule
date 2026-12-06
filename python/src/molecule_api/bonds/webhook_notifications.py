"""Send optional HMAC-signed notifications to a configured webhook."""

import hmac
import os
from datetime import UTC, datetime

from molecule_api.bonds.notification_http import NotificationHttp
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.notifications import Notification, NotificationResult
from molecule_api.secrets import SecretDefinition


class WebhookNotifications:
    name = "webhook"
    secret_definitions = (
        SecretDefinition(
            "NOTIFICATIONS_WEBHOOK_URL", "Destination URL for outbound notifications."
        ),
        SecretDefinition(
            "NOTIFICATIONS_WEBHOOK_SECRET",
            "HMAC signing key for outbound notifications.",
            required=False,
        ),
    )

    def __init__(
        self, url: str | None = None, secret: str | None = None, *, timeout: float = 10
    ) -> None:
        self._secret = secret
        self._http = NotificationHttp(url, timeout)

    @classmethod
    def from_environment(cls) -> "WebhookNotifications":
        return cls(
            os.environ.get("NOTIFICATIONS_WEBHOOK_URL"),
            os.environ.get("NOTIFICATIONS_WEBHOOK_SECRET"),
        )

    async def send(self, notification: Notification) -> NotificationResult:
        envelope: dict[str, object] = {
            "subject": notification["subject"],
            "body": notification["body"],
            "timestamp": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }
        if "metadata" in notification:
            envelope["metadata"] = dict(notification["metadata"])
        body = encode_payload(envelope)
        headers = {}
        if self._secret:
            signature = hmac.new(self._secret.encode(), body, "sha256").hexdigest()
            headers["X-Signature-256"] = f"sha256={signature}"
        return await self._http.post("Webhook", body, headers)

    async def close(self) -> None:
        await self._http.close()
