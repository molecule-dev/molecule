"""Slack bot messages, Block Kit buttons, and inbound signature verification."""

import hmac
import os
from collections.abc import Callable, Mapping
from time import time
from urllib.parse import parse_qsl

from molecule_api.bonds.channel_http import ChannelHttp, header_value, timestamp
from molecule_api.channel import (
    ChannelAttachment,
    ChannelFeatures,
    InboundMessage,
    OutboundMessage,
    SendResult,
)
from molecule_api.secrets import SecretDefinition


def _slack_attachment(attachment: ChannelAttachment) -> dict:
    fields = {}
    if filename := attachment.get("filename"):
        fields["title"] = filename
    if caption := attachment.get("caption"):
        fields.update(text=caption, fallback=caption)
    if url := attachment.get("url"):
        key = (
            "image_url"
            if attachment.get("contentType", "").startswith("image/")
            else "title_link"
        )
        fields[key] = url
    return fields


def _render(to: str, message: OutboundMessage) -> dict:
    body = {"channel": to}
    if (text := message.get("text")) is not None:
        body["text"] = text
    if thread := message.get("thread_id"):
        body["thread_ts"] = thread
    if message["kind"] == "rich" and (buttons := message.get("buttons")):
        blocks = []
        if text:
            blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": text}})
        blocks.append(
            {
                "type": "actions",
                "elements": [
                    {
                        "type": "button",
                        "text": {"type": "plain_text", "text": button["label"]},
                        "value": button["value"],
                        "action_id": f"mol_action_{index}",
                    }
                    for index, button in enumerate(buttons)
                ],
            }
        )
        body["blocks"] = blocks
    if attachments := message.get("attachments"):
        body["attachments"] = [
            _slack_attachment(attachment) for attachment in attachments
        ]
    return body


class SlackChannel:
    name = "slack"
    secret_definitions = (
        SecretDefinition(
            "SLACK_BOT_TOKEN",
            "Slack bot user OAuth token.",
            help_url="https://api.slack.com/apps",
        ),
        SecretDefinition(
            "SLACK_SIGNING_SECRET",
            "Slack app signing secret.",
            help_url="https://api.slack.com/apps",
            required=False,
        ),
    )

    def __init__(
        self,
        bot_token: str | None = None,
        signing_secret: str | None = None,
        *,
        endpoint: str = "https://slack.com/api",
        signature_tolerance: int = 300,
        timeout: float = 10,
        clock: Callable[[], float] = time,
    ) -> None:
        self._token = bot_token
        self._secret = signing_secret
        self._tolerance = signature_tolerance
        self._time = clock
        self._http = ChannelHttp("Slack", endpoint, timeout)

    @classmethod
    def from_environment(cls) -> "SlackChannel":
        return cls(
            os.environ.get("SLACK_BOT_TOKEN"), os.environ.get("SLACK_SIGNING_SECRET")
        )

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        if not self._token:
            raise RuntimeError("Slack bot token is required. Set SLACK_BOT_TOKEN.")
        result = await self._http.post(
            "/chat.postMessage",
            _render(to, message),
            {"Authorization": f"Bearer {self._token}"},
        )
        if not result.get("ok"):
            raise RuntimeError("Slack rejected chat.postMessage.")
        if not isinstance(value := result.get("ts"), str) or not value:
            raise ValueError("Slack message response is missing ts.")
        return {"messageId": value, "deliveredAt": timestamp(value)}

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        if not self._secret:
            return False
        signature = header_value(headers, "x-slack-signature")
        stamp = header_value(headers, "x-slack-request-timestamp")
        if (
            not signature
            or not stamp
            or not stamp.isascii()
            or not stamp.isdecimal()
            or len(stamp) > 20
        ):
            return False
        if abs(int(self._time()) - int(stamp)) > self._tolerance:
            return False
        raw = body.encode() if isinstance(body, str) else body
        digest = hmac.new(
            self._secret.encode(), f"v0:{stamp}:".encode() + raw, "sha256"
        ).hexdigest()
        return hmac.compare_digest(f"v0={digest}".encode(), signature.encode())

    def parse_inbound(self, payload: object) -> InboundMessage:
        event = payload
        if isinstance(payload, str):
            event = dict(parse_qsl(payload, keep_blank_values=True))
        if not isinstance(event, dict):
            raise TypeError("Slack inbound payload must be an object or slash command.")
        if isinstance(payload, str) or (
            isinstance(event.get("command"), str)
            and isinstance(event.get("user_id"), str)
        ):
            text = f"{event.get('command', '/unknown')} {event.get('text', '')}".strip()
            return {
                "from": event.get("user_id", "unknown"),
                "channel": self.name,
                "text": text,
                "payload": payload,
                "receivedAt": timestamp(None),
            }
        if event.get("type") != "event_callback" or not isinstance(
            message := event.get("event"), dict
        ):
            raise ValueError("Slack inbound payload has no supported event.")
        result: InboundMessage = {
            "from": message["user"]
            if isinstance(message.get("user"), str)
            else "unknown",
            "channel": self.name,
            "payload": payload,
            "receivedAt": timestamp(message.get("ts")),
        }
        if isinstance(text := message.get("text"), str):
            result["text"] = text
        if isinstance(thread := message.get("thread_ts"), str) and thread:
            result["thread_id"] = thread
        return result

    def list_supported_features(self) -> ChannelFeatures:
        return {
            "text": True,
            "buttons": True,
            "attachments": True,
            "threads": True,
            "signedWebhooks": True,
        }

    async def close(self) -> None:
        await self._http.close()
