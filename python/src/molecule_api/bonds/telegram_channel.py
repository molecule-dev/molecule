"""Telegram Bot API text, media, callbacks, and forum-topic support."""

import hmac
import os
from collections.abc import Mapping
from typing import Literal
from urllib.parse import quote

from molecule_api.bonds.channel_http import ChannelHttp, header_value, timestamp
from molecule_api.channel import (
    ChannelAttachment,
    ChannelFeatures,
    InboundMessage,
    OutboundMessage,
    SendResult,
)
from molecule_api.secrets import SecretDefinition


def _sender(value: object) -> str:
    if not isinstance(value, dict):
        raise TypeError("Telegram inbound message requires a sender ID.")
    identifier = value.get("id")
    if type(identifier) is not int or abs(identifier) > 2**53 - 1:
        raise TypeError("Telegram inbound message requires a sender ID.")
    return str(identifier)


def _thread(result: InboundMessage, message: dict) -> None:
    if type(value := message.get("message_thread_id")) is int:
        result["thread_id"] = str(value)


def _media(message: dict, caption: str | None) -> list[ChannelAttachment]:
    items: list[ChannelAttachment] = []
    photos = message.get("photo")
    if isinstance(photos, list) and photos and isinstance(photos[-1], dict):
        photo = photos[-1]
        if isinstance(
            filename := photo.get("file_unique_id", photo.get("file_id")), str
        ):
            items.append({"filename": filename, "contentType": "image/jpeg"})
    if isinstance(document := message.get("document"), dict):
        items.append(
            {
                target: document[source]
                for source, target in (
                    ("file_name", "filename"),
                    ("mime_type", "contentType"),
                )
                if isinstance(document.get(source), str) and document[source]
            }
        )
    if caption:
        for item in items:
            item["caption"] = caption
    return items


class TelegramChannel:
    name = "telegram"
    secret_definitions = (
        SecretDefinition(
            "CHANNEL_TELEGRAM_BOT_TOKEN",
            "Telegram Bot API token.",
            help_url="https://t.me/BotFather",
        ),
        SecretDefinition(
            "CHANNEL_TELEGRAM_WEBHOOK_SECRET",
            "Secret sent in Telegram webhook headers.",
            required=False,
        ),
    )

    def __init__(
        self,
        bot_token: str | None = None,
        webhook_secret: str | None = None,
        *,
        endpoint: str = "https://api.telegram.org",
        parse_mode: Literal["HTML", "MarkdownV2"] = "HTML",
        timeout: float = 10,
    ) -> None:
        self._token = bot_token
        self._secret = webhook_secret
        self._parse_mode = parse_mode
        self._http = ChannelHttp("Telegram", endpoint, timeout)

    @classmethod
    def from_environment(cls) -> "TelegramChannel":
        return cls(
            os.environ.get("CHANNEL_TELEGRAM_BOT_TOKEN"),
            os.environ.get("CHANNEL_TELEGRAM_WEBHOOK_SECRET"),
        )

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        if not self._token:
            raise RuntimeError(
                "Telegram bot token is not configured. Set CHANNEL_TELEGRAM_BOT_TOKEN."
            )
        body: dict[str, object] = {"chat_id": to}
        method = "sendMessage"
        if thread := message.get("thread_id"):
            body["message_thread_id"] = (
                int(thread) if thread.isascii() and thread.isdecimal() else thread
            )
        if message.get("text"):
            body["parse_mode"] = self._parse_mode
        attachments = message.get("attachments", [])
        if message["kind"] == "media" and attachments:
            attachment = attachments[0]
            is_image = attachment.get("contentType", "").startswith(
                "image/"
            ) or attachment.get("filename", "").lower().endswith(
                (".png", ".jpg", ".jpeg", ".gif", ".webp")
            )
            if not (url := attachment.get("url")):
                raise ValueError("Telegram media delivery requires an attachment URL.")
            method, key = (
                ("sendPhoto", "photo") if is_image else ("sendDocument", "document")
            )
            body[key] = url
            if (caption := message.get("text", attachment.get("caption"))) is not None:
                body["caption"] = caption
        elif "text" in message:
            body["text"] = message["text"]
        if buttons := message.get("buttons"):
            body["reply_markup"] = {
                "inline_keyboard": [
                    [
                        {"text": button["label"], "callback_data": button["value"]}
                        for button in buttons
                    ]
                ]
            }
        data = await self._http.post(
            f"/bot{quote(self._token, safe=':')}/{method}", body
        )
        result = data.get("result")
        if (
            not data.get("ok")
            or not isinstance(result, dict)
            or "message_id" not in result
        ):
            raise RuntimeError(f"Telegram rejected {method}.")
        return {
            "messageId": str(result["message_id"]),
            "deliveredAt": timestamp(result.get("date")),
        }

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        provided = header_value(headers, "x-telegram-bot-api-secret-token")
        return bool(
            self._secret
            and provided
            and hmac.compare_digest(self._secret.encode(), provided.encode())
        )

    def parse_inbound(self, payload: object) -> InboundMessage:
        if not isinstance(payload, dict):
            raise TypeError("Telegram inbound payload must be an object.")
        for key in ("message", "edited_message", "channel_post", "edited_channel_post"):
            if isinstance(message := payload.get(key), dict):
                result: InboundMessage = {
                    "from": _sender(message.get("from") or message.get("chat")),
                    "channel": self.name,
                    "payload": payload,
                    "receivedAt": timestamp(message.get("date")),
                }
                caption = (
                    message.get("caption")
                    if isinstance(message.get("caption"), str)
                    else None
                )
                if isinstance(text := message.get("text", caption), str):
                    result["text"] = text
                if items := _media(message, caption):
                    result["attachments"] = items
                _thread(result, message)
                return result
        for key, text_field in (("callback_query", "data"), ("inline_query", "query")):
            if isinstance(message := payload.get(key), dict):
                result = {
                    "from": _sender(message.get("from")),
                    "channel": self.name,
                    "payload": payload,
                    "receivedAt": timestamp(None),
                }
                if isinstance(text := message.get(text_field), str):
                    result["text"] = text
                if isinstance(inner := message.get("message"), dict):
                    _thread(result, inner)
                return result
        raise ValueError("Telegram inbound payload has no supported update.")

    def list_supported_features(self) -> ChannelFeatures:
        return {
            "text": True,
            "buttons": True,
            "attachments": True,
            "threads": True,
            "signedWebhooks": False,
        }

    async def close(self) -> None:
        await self._http.close()
