"""In-process development email capture with optional transport forwarding."""

from collections import deque
from dataclasses import asdict
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.activity import Activity, ActivityEvent, ActivityStatus
from molecule_api.analytics import Analytics
from molecule_api.emails import (
    Address,
    EmailMessage,
    EmailSendResult,
    EmailTransport,
    materialize_attachments,
)


class EmailCapture:
    """Retain recent outbound messages for application-owned tests and previews."""

    def __init__(
        self,
        forward: EmailTransport | None = None,
        *,
        capacity: int = 100,
        activity: Activity | None = None,
        analytics: Analytics | None = None,
    ) -> None:
        self._messages: deque[EmailMessage] = deque(maxlen=capacity)
        self._forward = forward
        self._activity = activity
        self._analytics = analytics

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    def set_default_activity(self, activity: Activity) -> None:
        if self._activity is None:
            self._activity = activity

    @property
    def messages(self) -> tuple[EmailMessage, ...]:
        """Return the captured messages in send order."""
        return tuple(self._messages)

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Capture the message and use the forwarder's result when configured."""
        message = await materialize_attachments(message)
        self._messages.append(message)
        recipients = (
            (message.to,) if isinstance(message.to, (str, Address)) else message.to
        )
        accepted = tuple(
            recipient.address if isinstance(recipient, Address) else recipient
            for recipient in recipients
        )
        event_id = str(uuid4())
        status: ActivityStatus = "captured"
        result = EmailSendResult(accepted, message_id=f"captured-{event_id}")
        if self._forward is not None:
            try:
                result = await self._forward.send_mail(message)
                status = "sent"
            except Exception:
                if self._analytics is not None:
                    self._analytics.track_bond_failure(
                        "emails-capture", "send", error_name="EmailDeliveryError"
                    )
                await self._record(
                    event_id,
                    "failed",
                    message,
                    accepted,
                    {"error": "Email delivery failed"},
                )
                raise
        outcome: dict[str, object] = {
            "accepted": result.accepted,
            "rejected": result.rejected,
        }
        if result.message_id is not None:
            outcome["messageId"] = result.message_id
        if result.response is not None:
            outcome["response"] = result.response
        await self._record(event_id, status, message, accepted, outcome)
        return result

    async def _record(
        self,
        event_id: str,
        status: ActivityStatus,
        message: EmailMessage,
        accepted: tuple[str, ...],
        outcome: dict[str, object],
    ) -> None:
        if self._activity is None or not self._activity.has_sink():
            return
        payload = asdict(message)
        for key, wire_key in (
            ("sender", "from"),
            ("reply_to", "replyTo"),
            ("subject_key", "subjectKey"),
            ("text_key", "textKey"),
            ("html_key", "htmlKey"),
        ):
            payload[wire_key] = payload.pop(key)
        for attachment in payload["attachments"]:
            attachment["contentType"] = attachment.pop("content_type")
            if isinstance(content := attachment["content"], bytes):
                attachment["content"] = {"type": "Buffer", "data": list(content)}
        event: ActivityEvent = {
            "id": event_id,
            "type": "email",
            "status": status,
            "summary": message.subject,
            "payload": {
                key: value for key, value in payload.items() if value is not None
            },
            "result": outcome,
            "timestamp": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }
        if accepted:
            event["recipient"] = accepted[0]
        if not await self._activity.try_record(event) and self._analytics is not None:
            self._analytics.track_bond_failure(
                "emails-capture", "record", error_name="ActivitySinkError"
            )
