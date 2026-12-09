"""Facebook Messenger text, button templates, media, and signed inbound events."""

import os
from collections.abc import Mapping
from urllib.parse import quote, urlencode

from molecule_api.bonds.channel_http import ChannelHttp, record, timestamp
from molecule_api.bonds.meta_channel import (
    GRAPH_ENDPOINT,
    GRAPH_VERSION,
    first_record,
    verify_meta_signature,
)
from molecule_api.channel import (
    ChannelAttachment,
    ChannelFeatures,
    InboundMessage,
    OutboundMessage,
    SendResult,
)
from molecule_api.secrets import SecretDefinition

_MEDIA_EXTENSIONS = {
    "image": (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"),
    "video": (".mp4", ".mov", ".webm", ".avi", ".mkv"),
    "audio": (".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"),
}
_CONTENT_TYPES = {
    "image": "image/*",
    "video": "video/*",
    "audio": "audio/*",
    "file": "application/octet-stream",
}


def _attachment_type(attachment: ChannelAttachment) -> str:
    kind = attachment.get("contentType", "").lower().split("/", 1)[0]
    if kind in _MEDIA_EXTENSIONS:
        return kind
    filename = attachment.get("filename", "").lower()
    return next(
        (
            name
            for name, extensions in _MEDIA_EXTENSIONS.items()
            if filename.endswith(extensions)
        ),
        "file",
    )


def _render(message: OutboundMessage) -> dict:
    text = message.get("text")
    fields = {"text": text} if text is not None else {}
    if message["kind"] == "media" and (attachments := message.get("attachments")):
        first = attachments[0]
        payload = (
            {"url": first["url"], "is_reusable": False} if first.get("url") else {}
        )
        return {"attachment": {"type": _attachment_type(first), "payload": payload}}
    if message["kind"] != "rich" or not (buttons := message.get("buttons")):
        return fields
    if len(buttons) <= 3:
        return {
            "attachment": {
                "type": "template",
                "payload": {
                    "template_type": "button",
                    "text": text or "",
                    "buttons": [
                        {
                            "type": "postback",
                            "title": button["label"],
                            "payload": button["value"],
                        }
                        for button in buttons
                    ],
                },
            }
        }
    return {
        **fields,
        "quick_replies": [
            {
                "content_type": "text",
                "title": button["label"],
                "payload": button["value"],
            }
            for button in buttons
        ],
    }


class MessengerChannel:
    name = "messenger"
    secret_definitions = (
        SecretDefinition(
            "CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN", "Messenger Page access token."
        ),
        SecretDefinition(
            "CHANNEL_MESSENGER_APP_SECRET",
            "Meta application secret for Messenger webhooks.",
        ),
    )

    def __init__(
        self,
        page_access_token: str | None = None,
        app_secret: str | None = None,
        *,
        endpoint: str = GRAPH_ENDPOINT,
        version: str = GRAPH_VERSION,
        messaging_type: str = "RESPONSE",
        timeout: float = 10,
    ) -> None:
        self._token = page_access_token
        self._secret = app_secret
        self._version = version
        self._messaging_type = messaging_type
        self._http = ChannelHttp("Messenger", endpoint, timeout)

    @classmethod
    def from_environment(cls) -> "MessengerChannel":
        return cls(
            os.environ.get("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN"),
            os.environ.get("CHANNEL_MESSENGER_APP_SECRET"),
        )

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        if not to:
            raise ValueError("Messenger recipient is required.")
        if not self._token:
            raise RuntimeError(
                "Messenger page access token is required. Set CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN."
            )
        query = urlencode({"access_token": self._token})
        result = await self._http.post(
            f"/{quote(self._version, safe='')}/me/messages?{query}",
            {
                "recipient": {"id": to},
                "messaging_type": self._messaging_type,
                "message": _render(message),
            },
        )
        if result.get("error"):
            raise RuntimeError("Messenger rejected the message.")
        return {
            "messageId": str(result.get("message_id", "")),
            "deliveredAt": timestamp(None),
        }

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        return verify_meta_signature(self._secret, headers, body)

    def parse_inbound(self, payload: object) -> InboundMessage:
        if not isinstance(payload, dict):
            raise TypeError("Messenger inbound payload must be an object.")
        entry = first_record(payload.get("entry"))
        event = first_record(entry.get("messaging"))
        if not event:
            raise ValueError("Messenger inbound payload has no messaging entry.")
        result: InboundMessage = {
            "from": str(record(event.get("sender")).get("id", "")),
            "channel": self.name,
            "payload": payload,
            "receivedAt": timestamp(event.get("timestamp"), divisor=1000),
        }
        if isinstance(message := event.get("message"), dict):
            if isinstance(
                text := record(message.get("quick_reply")).get(
                    "payload", message.get("text")
                ),
                str,
            ):
                result["text"] = text
            if isinstance(attachments := message.get("attachments"), list):
                normalized = []
                for item in attachments:
                    attachment: ChannelAttachment = {}
                    if url := record(record(item).get("payload")).get("url"):
                        attachment["url"] = url
                    if content_type := _CONTENT_TYPES.get(record(item).get("type")):
                        attachment["contentType"] = content_type
                    normalized.append(attachment)
                if normalized:
                    result["attachments"] = normalized
            return result
        if isinstance(postback := event.get("postback"), dict):
            if isinstance(text := postback.get("payload", postback.get("title")), str):
                result["text"] = text
            return result
        if "delivery" in event or "read" in event:
            return result
        raise ValueError("Messenger inbound payload has no supported event.")

    def list_supported_features(self) -> ChannelFeatures:
        return {
            "text": True,
            "buttons": True,
            "attachments": True,
            "threads": False,
            "signedWebhooks": True,
        }

    async def close(self) -> None:
        await self._http.close()
