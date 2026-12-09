"""Discord REST messages and Ed25519 interaction verification."""

import os
from collections.abc import Mapping
from datetime import UTC, datetime
from urllib.parse import quote

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from molecule_api.bonds.channel_http import ChannelHttp, header_value, record, timestamp
from molecule_api.channel import (
    ChannelFeatures,
    InboundMessage,
    OutboundMessage,
    SendResult,
)
from molecule_api.secrets import SecretDefinition


def _render(message: OutboundMessage) -> dict:
    fields: dict[str, object] = {}
    if content := message.get("text"):
        fields["content"] = content
    if buttons := message.get("buttons"):
        fields["components"] = [
            {
                "type": 1,
                "components": [
                    {
                        "type": 2,
                        "style": 1,
                        "label": button["label"],
                        "custom_id": button["value"],
                    }
                    for button in buttons
                ],
            }
        ]
    embeds = []
    for attachment in message.get("attachments", []):
        if not (url := attachment.get("url")):
            continue
        embed: dict[str, object] = {"url": url}
        if caption := attachment.get("caption"):
            embed["description"] = caption
        if attachment.get("contentType", "").startswith("image/"):
            embed["image"] = {"url": url}
        embeds.append(embed)
    if embeds:
        fields["embeds"] = embeds
    if thread := message.get("thread_id"):
        fields["thread_id"] = thread
    return fields


class DiscordChannel:
    name = "discord"
    secret_definitions = (
        SecretDefinition(
            "CHANNEL_DISCORD_BOT_TOKEN",
            "Discord application bot token.",
            help_url="https://discord.com/developers/applications",
        ),
        SecretDefinition(
            "CHANNEL_DISCORD_PUBLIC_KEY",
            "Discord application public key for webhook signatures.",
            help_url="https://discord.com/developers/applications",
        ),
    )

    def __init__(
        self,
        bot_token: str | None = None,
        public_key: str | None = None,
        *,
        endpoint: str = "https://discord.com/api/v10",
        timeout: float = 10,
    ) -> None:
        self._token = bot_token
        self._key = None
        if public_key:
            try:
                self._key = Ed25519PublicKey.from_public_bytes(
                    bytes.fromhex(public_key)
                )
            except ValueError:
                pass
        self._http = ChannelHttp("Discord", endpoint, timeout)

    @classmethod
    def from_environment(cls) -> "DiscordChannel":
        return cls(
            os.environ.get("CHANNEL_DISCORD_BOT_TOKEN"),
            os.environ.get("CHANNEL_DISCORD_PUBLIC_KEY"),
        )

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        if not to:
            raise ValueError("Discord channel ID is required.")
        if not self._token:
            raise RuntimeError(
                "Discord bot token is required. Set CHANNEL_DISCORD_BOT_TOKEN."
            )
        response = await self._http.post(
            f"/channels/{quote(to, safe='')}/messages",
            _render(message),
            {"Authorization": f"Bot {self._token}"},
        )
        when = timestamp(None)
        if isinstance(value := response.get("timestamp"), str):
            try:
                parsed = datetime.fromisoformat(value)
                when = (
                    parsed.replace(tzinfo=UTC)
                    if parsed.tzinfo is None
                    else parsed.astimezone(UTC)
                )
            except ValueError:
                pass
        return {"messageId": str(response.get("id", "")), "deliveredAt": when}

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        signature = header_value(headers, "x-signature-ed25519")
        stamp = header_value(headers, "x-signature-timestamp")
        if self._key is None or not signature or len(signature) != 128 or not stamp:
            return False
        raw_body = body.encode() if isinstance(body, str) else body
        try:
            self._key.verify(bytes.fromhex(signature), stamp.encode() + raw_body)
        except (ValueError, InvalidSignature):
            return False
        return True

    def parse_inbound(self, payload: object) -> InboundMessage:
        if not isinstance(payload, dict):
            raise TypeError("Discord inbound payload must be an object.")
        sender = (
            record(record(payload.get("member")).get("user"))
            or record(payload.get("user"))
            or record(payload.get("author"))
        )
        result: InboundMessage = {
            "from": str(sender.get("id", "")),
            "channel": self.name,
            "receivedAt": timestamp(None),
            "payload": payload,
        }
        if thread := record(payload.get("channel")).get("id") or payload.get(
            "channel_id"
        ):
            result["thread_id"] = str(thread)
        details = record(payload.get("data"))
        interaction = payload.get("type")
        if interaction == 2:
            if command := details.get("name"):
                result["text"] = f"/{command}"
        elif interaction == 3:
            if isinstance(custom_id := details.get("custom_id"), str):
                result["text"] = custom_id
        elif isinstance(text := payload.get("content"), str):
            result["text"] = text
        attachments = record(payload.get("message")).get("attachments")
        if isinstance(attachments, list) and attachments:
            result["attachments"] = [
                {
                    target: item[source]
                    for source, target in (
                        ("filename", "filename"),
                        ("url", "url"),
                        ("content_type", "contentType"),
                    )
                    if isinstance(item.get(source), str)
                }
                for item in attachments
                if isinstance(item, dict)
            ]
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
