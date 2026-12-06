"""Send formatted notifications through a Slack incoming webhook."""

import os

from molecule_api.bonds.notification_http import NotificationHttp
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.notifications import Notification, NotificationResult
from molecule_api.secrets import SecretDefinition


class SlackNotifications:
    name = "slack"
    secret_definitions = (
        SecretDefinition(
            "NOTIFICATIONS_SLACK_WEBHOOK_URL",
            "Slack incoming webhook URL.",
            help_url="https://api.slack.com/messaging/webhooks",
        ),
    )

    def __init__(self, webhook_url: str | None = None, *, timeout: float = 10) -> None:
        self._http = NotificationHttp(webhook_url, timeout)

    @classmethod
    def from_environment(cls) -> "SlackNotifications":
        return cls(os.environ.get("NOTIFICATIONS_SLACK_WEBHOOK_URL"))

    async def send(self, notification: Notification) -> NotificationResult:
        body = encode_payload(
            {"text": f"*{notification['subject']}*\n{notification['body']}"}
        )
        return await self._http.post("Slack webhook", body)

    async def close(self) -> None:
        await self._http.close()
