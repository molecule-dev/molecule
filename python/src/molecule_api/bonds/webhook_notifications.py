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
            "NOTIFICATIONS_WEBHOOK_URL",
            "Notification webhook URL — HTTPS endpoint that receives notification POSTs from your app.",
            example="https://example.com/hooks/notify",
        ),
        SecretDefinition(
            "NOTIFICATIONS_WEBHOOK_SECRET",
            "Notification webhook signing secret — Shared secret used to HMAC-sign webhook payloads "
            "so the receiver can verify them; share it with the receiving service. "
            "Auto-generated at scaffold — no manual setup needed.",
            required=False,
        ),
    )

    def __init__(
        self, url: str | None = None, secret: str | None = None, *, timeout: float = 10
    ) -> None:
        self._secret = (
            os.environ.get("NOTIFICATIONS_WEBHOOK_SECRET") if secret is None else secret
        )
        destination = (
            os.environ.get("NOTIFICATIONS_WEBHOOK_URL") if url is None else url
        )
        self._http = NotificationHttp(destination, timeout)

    @classmethod
    def from_environment(cls) -> "WebhookNotifications":
        return cls()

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
