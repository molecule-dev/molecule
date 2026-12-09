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
            "Slack incoming webhook URL — Create a Slack app → Incoming Webhooks → "
            "Add New Webhook to Workspace, then copy the URL.",
            help_url="https://api.slack.com/apps",
            example="https://hooks.slack.com/services/T00000000/B00000000/XXXX",
        ),
    )

    def __init__(self, webhook_url: str | None = None, *, timeout: float = 10) -> None:
        destination = (
            os.environ.get("NOTIFICATIONS_SLACK_WEBHOOK_URL")
            if webhook_url is None
            else webhook_url
        )
        self._http = NotificationHttp(destination, timeout)

    @classmethod
    def from_environment(cls) -> "SlackNotifications":
        return cls()

    async def send(self, notification: Notification) -> NotificationResult:
        body = encode_payload(
            {"text": f"*{notification['subject']}*\n{notification['body']}"}
        )
        return await self._http.post(
            "Slack", body, missing_url_message="Slack webhook URL not configured."
        )

    async def close(self) -> None:
        await self._http.close()
