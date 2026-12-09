"""WhatsApp Cloud API messages, approved templates, and signed inbound events."""

import os
from collections.abc import Mapping
from typing import NotRequired, TypedDict, cast
from urllib.parse import quote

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
    "image": (".png", ".jpg", ".jpeg", ".gif"),
    "sticker": (".webp",),
    "audio": (".mp3", ".ogg", ".amr", ".aac", ".m4a"),
    "video": (".mp4", ".3gp", ".mov"),
}


class Template(TypedDict):
    name: str
    language: str
    bodyParameters: NotRequired[list[str]]


class WhatsAppPayload(TypedDict):
    template: NotRequired[Template]


class WhatsAppMessage(OutboundMessage):
    payload: NotRequired[WhatsAppPayload]


def _media_type(attachment: ChannelAttachment) -> str:
    content_type = attachment.get("contentType", "")
    if content_type == "image/webp":
        return "sticker"
    kind = content_type.split("/", 1)[0]
    if kind in {"image", "audio", "video"}:
        return kind
    filename = attachment.get("filename", "").lower()
    return next(
        (
            name
            for name, extensions in _MEDIA_EXTENSIONS.items()
            if filename.endswith(extensions)
        ),
        "document",
    )


def _render(to: str, message: WhatsAppMessage) -> dict:
    body: dict[str, object] = {
        "messaging_product": "whatsapp",
        "recipient_type": "individual",
        "to": to,
    }
    if template := message.get("payload", {}).get("template"):
        fields: dict[str, object] = {
            "name": template["name"],
            "language": {"code": template["language"]},
        }
        if parameters := template.get("bodyParameters"):
            fields["components"] = [
                {
                    "type": "body",
                    "parameters": [
                        {"type": "text", "text": item} for item in parameters
                    ],
                }
            ]
        return {**body, "type": "template", "template": fields}
    if message["kind"] == "rich" and (buttons := message.get("buttons")):
        details: dict[str, object] = {
            "type": "button",
            "action": {
                "buttons": [
                    {
                        "type": "reply",
                        "reply": {"id": button["value"], "title": button["label"]},
                    }
                    for button in buttons[:3]
                ]
            },
        }
        if text := message.get("text"):
            details["body"] = {"text": text}
        return {**body, "type": "interactive", "interactive": details}
    if (
        message["kind"] == "media"
        and (attachments := message.get("attachments"))
        and (url := attachments[0].get("url"))
    ):
        first = attachments[0]
        kind = _media_type(first)
        media = {"link": url}
        if (
            kind not in {"audio", "sticker"}
            and (caption := first.get("caption", message.get("text"))) is not None
        ):
            media["caption"] = caption
        if kind == "document" and (filename := first.get("filename")):
            media["filename"] = filename
        return {**body, "type": kind, kind: media}
    return {**body, "type": "text", "text": {"body": message.get("text", "")}}


def _inbound_text(kind: object, message: dict) -> str | None:
    if kind == "text":
        return record(message.get("text")).get("body")
    if kind == "button":
        button = record(message.get("button"))
        return button.get("payload", button.get("text"))
    if kind == "interactive":
        details = record(message.get("interactive"))
        button = record(details.get("button_reply"))
        option = record(details.get("list_reply"))
        return (
            button.get("id")
            or option.get("id")
            or button.get("title")
            or option.get("title")
        )
    if kind == "location" and (location := record(message.get("location"))):
        coordinates = f"{location.get('latitude')},{location.get('longitude')}"
        return " ".join(
            str(part)
            for part in (coordinates, location.get("name"), location.get("address"))
            if part
        )
    return None


class WhatsAppChannel:
    name = "whatsapp"
    secret_definitions = (
        SecretDefinition(
            "CHANNEL_WHATSAPP_ACCESS_TOKEN", "WhatsApp Cloud API access token."
        ),
        SecretDefinition(
            "CHANNEL_WHATSAPP_PHONE_NUMBER_ID", "WhatsApp Cloud API phone number ID."
        ),
        SecretDefinition(
            "CHANNEL_WHATSAPP_APP_SECRET",
            "Meta application secret for WhatsApp webhooks.",
        ),
    )

    def __init__(
        self,
        access_token: str | None = None,
        phone_number_id: str | None = None,
        app_secret: str | None = None,
        *,
        endpoint: str = GRAPH_ENDPOINT,
        version: str = GRAPH_VERSION,
        timeout: float = 10,
    ) -> None:
        self._token = access_token
        self._phone = phone_number_id
        self._secret = app_secret
        self._version = version
        self._http = ChannelHttp("WhatsApp", endpoint, timeout)

    @classmethod
    def from_environment(cls) -> "WhatsAppChannel":
        return cls(
            os.environ.get("CHANNEL_WHATSAPP_ACCESS_TOKEN"),
            os.environ.get("CHANNEL_WHATSAPP_PHONE_NUMBER_ID"),
            os.environ.get("CHANNEL_WHATSAPP_APP_SECRET"),
        )

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        if not self._token:
            raise RuntimeError(
                "WhatsApp access token is required. Set CHANNEL_WHATSAPP_ACCESS_TOKEN."
            )
        if not self._phone:
            raise RuntimeError(
                "WhatsApp phone number ID is required. Set CHANNEL_WHATSAPP_PHONE_NUMBER_ID."
            )
        route = (
            f"/{quote(self._version, safe='')}/{quote(self._phone, safe='')}/messages"
        )
        data = await self._http.post(
            route,
            _render(to, cast(WhatsAppMessage, message)),
            {"Authorization": f"Bearer {self._token}"},
        )
        if not (identifier := first_record(data.get("messages")).get("id")):
            raise ValueError("WhatsApp response is missing a message ID.")
        return {"messageId": str(identifier), "deliveredAt": timestamp(None)}

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        return verify_meta_signature(self._secret, headers, body)

    def parse_inbound(self, payload: object) -> InboundMessage:
        if not isinstance(payload, dict):
            raise TypeError("WhatsApp inbound payload must be an object.")
        entry = first_record(payload.get("entry"))
        value = first_record(entry.get("changes")).get("value")
        if not isinstance(value, dict):
            raise TypeError("WhatsApp inbound payload has no supported event.")
        message = first_record(value.get("messages"))
        sender = (
            message.get("from")
            if message
            else record(value.get("metadata")).get("display_phone_number")
        )
        result: InboundMessage = {
            "from": str(sender or ""),
            "channel": self.name,
            "payload": payload,
            "receivedAt": timestamp(message.get("timestamp")),
        }
        kind = message.get("type")
        if (
            isinstance(kind, str)
            and kind in {"image", "audio", "video", "document", "sticker"}
            and (media := record(message.get(kind)))
        ):
            result["attachments"] = [
                {
                    target: media[source]
                    for source, target in (
                        ("filename", "filename"),
                        ("mime_type", "contentType"),
                        ("caption", "caption"),
                    )
                    if isinstance(media.get(source), str) and media[source]
                }
            ]
            text = media.get("caption")
        else:
            text = _inbound_text(kind, message)
        if isinstance(text, str):
            result["text"] = text
        return result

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
