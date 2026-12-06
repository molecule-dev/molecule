"""In-process development email capture with optional transport forwarding."""

from collections import deque
from uuid import uuid4

from molecule_api.emails import Address, EmailMessage, EmailSendResult, EmailTransport


class EmailCapture:
    """Retain recent outbound messages for application-owned tests and previews."""

    def __init__(
        self, forward: EmailTransport | None = None, *, capacity: int = 100
    ) -> None:
        self._messages: deque[EmailMessage] = deque(maxlen=capacity)
        self._forward = forward

    @property
    def messages(self) -> tuple[EmailMessage, ...]:
        """Return the captured messages in send order."""
        return tuple(self._messages)

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Capture the message and use the forwarder's result when configured."""
        self._messages.append(message)
        if self._forward is not None:
            return await self._forward.send_mail(message)
        recipients = (
            (message.to,) if isinstance(message.to, (str, Address)) else message.to
        )
        accepted = tuple(
            recipient.address if isinstance(recipient, Address) else recipient
            for recipient in recipients
        )
        return EmailSendResult(accepted, message_id=str(uuid4()))
