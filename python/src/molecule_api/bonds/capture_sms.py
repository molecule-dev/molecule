"""Capture SMS sends as activity with optional delivery forwarding."""

from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.activity import Activity, ActivityStatus
from molecule_api.bonds.sms_delivery import BatchSMS
from molecule_api.sms import SMSOptions, SMSProvider, SMSResult, SMSStatus


class SMSCapture(BatchSMS):
    def __init__(
        self, forward: SMSProvider | None = None, *, activity: Activity | None = None
    ) -> None:
        self._forward = forward
        self._activity = activity

    def set_default_activity(self, activity: Activity) -> None:
        if self._activity is None:
            self._activity = activity

    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult:
        identifier = str(uuid4())
        if self._forward is None:
            result: SMSResult = {
                "id": f"captured-{identifier}",
                "status": "sent",
                "to": to,
            }
            status: ActivityStatus = "captured"
        else:
            try:
                result = await self._forward.send(to, message, options)
            except Exception as error:
                await self._record(
                    identifier,
                    to,
                    message,
                    options,
                    "failed",
                    {"error": type(error).__name__},
                )
                raise
            status = "failed" if result["status"] == "failed" else "sent"
        await self._record(identifier, to, message, options, status, result)
        return result

    async def _record(
        self,
        identifier: str,
        to: str,
        message: str,
        options: SMSOptions | None,
        status: ActivityStatus,
        result: object,
    ) -> None:
        if self._activity is not None:
            payload: dict[str, object] = {"to": to, "message": message}
            if options is not None:
                fields = dict(options)
                if (scheduled := options.get("scheduledAt")) is not None:
                    if scheduled.tzinfo is None:
                        scheduled = scheduled.replace(tzinfo=UTC)
                    fields["scheduledAt"] = scheduled.astimezone(UTC).isoformat()
                payload["options"] = fields
            await self._activity.record(
                {
                    "id": identifier,
                    "type": "sms",
                    "status": status,
                    "recipient": to,
                    "summary": message,
                    "payload": payload,
                    "result": result,
                    "timestamp": datetime.now(UTC)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z"),
                }
            )

    async def get_status(self, message_id: str) -> SMSStatus:
        if self._forward is not None:
            return await self._forward.get_status(message_id)
        return {"id": message_id, "status": "sent"}
