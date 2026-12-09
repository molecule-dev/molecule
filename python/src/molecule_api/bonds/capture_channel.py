"""Record channel sends through the activity sink with optional forwarding."""

from collections.abc import Mapping
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.activity import Activity, ActivityEvent, ActivityStatus
from molecule_api.channel import (
    ChannelFeatures,
    ChannelProvider,
    InboundMessage,
    OutboundMessage,
    SendResult,
)


class ChannelCapture:
    def __init__(
        self,
        forward: ChannelProvider | None = None,
        *,
        activity: Activity | None = None,
        name: str | None = None,
    ) -> None:
        self._forward = forward
        self._activity = activity
        self.name = name or (forward.name if forward is not None else "capture")

    def set_default_activity(self, activity: Activity) -> None:
        if self._activity is None:
            self._activity = activity

    async def send_message(self, to: str, message: OutboundMessage) -> SendResult:
        identifier = str(uuid4())
        if self._forward is not None:
            try:
                result = await self._forward.send_message(to, message)
            except Exception as error:
                await self._record(
                    identifier, to, message, "failed", {"error": type(error).__name__}
                )
                raise
            status: ActivityStatus = "sent"
        else:
            result = {
                "messageId": f"captured-{identifier}",
                "deliveredAt": datetime.now(UTC),
            }
            status = "captured"
        await self._record(
            identifier,
            to,
            message,
            status,
            {**result, "deliveredAt": result["deliveredAt"].isoformat()},
        )
        return result

    async def _record(
        self,
        identifier: str,
        to: str,
        message: OutboundMessage,
        status: ActivityStatus,
        result: Mapping[str, object],
    ) -> None:
        if self._activity is None:
            return
        content = dict(message)
        if attachments := message.get("attachments"):
            content["attachments"] = [
                {**item, "data": {"type": "Buffer", "data": list(item["data"])}}
                if "data" in item
                else dict(item)
                for item in attachments
            ]
        event: ActivityEvent = {
            "id": identifier,
            "type": "channel",
            "status": status,
            "recipient": to,
            "payload": {"to": to, "message": content},
            "result": result,
            "timestamp": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }
        if "text" in message:
            event["summary"] = message["text"]
        await self._activity.record(event)

    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool:
        return self._forward is not None and self._forward.verify_webhook_signature(
            headers, body
        )

    def parse_inbound(self, payload: object) -> InboundMessage:
        if self._forward is not None:
            return self._forward.parse_inbound(payload)
        return {
            "from": "",
            "channel": self.name,
            "payload": payload,
            "receivedAt": datetime.now(UTC),
        }

    def list_supported_features(self) -> ChannelFeatures:
        if self._forward is not None:
            return self._forward.list_supported_features()
        return {
            "text": True,
            "buttons": True,
            "attachments": True,
            "threads": True,
            "signedWebhooks": False,
        }
