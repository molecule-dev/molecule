"""Send and query SMS through the Twilio Messages REST resource."""

import os
from datetime import UTC
from email.utils import parsedate_to_datetime
from urllib.parse import quote

import httpx

from molecule_api.bonds.sms_delivery import BatchSMS, SMSHttp
from molecule_api.secrets import SecretDefinition
from molecule_api.sms import DeliveryStatus, SMSOptions, SMSResult, SMSStatus


def _status(value: str) -> DeliveryStatus:
    if value in {"sending", "sent"}:
        return "sent"
    if value in {"delivered", "read"}:
        return "delivered"
    if value in {"canceled", "failed", "undelivered"}:
        return "failed"
    return "queued"


class TwilioSMS(BatchSMS):
    secret_definitions = (
        SecretDefinition(
            "TWILIO_ACCOUNT_SID",
            "Account SID from the Twilio Console.",
            help_url="https://console.twilio.com/",
        ),
        SecretDefinition(
            "TWILIO_AUTH_TOKEN",
            "Auth token from the Twilio Console.",
            help_url="https://console.twilio.com/",
        ),
        SecretDefinition("TWILIO_FROM_NUMBER", "Twilio sender number in E.164 format."),
    )

    def __init__(
        self,
        account_sid: str | None = None,
        auth_token: str | None = None,
        default_from: str | None = None,
        *,
        endpoint: str = "https://api.twilio.com",
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._account = (
            os.getenv("TWILIO_ACCOUNT_SID") if account_sid is None else account_sid
        )
        self._token = (
            os.getenv("TWILIO_AUTH_TOKEN") if auth_token is None else auth_token
        )
        self._sender = (
            os.getenv("TWILIO_FROM_NUMBER") if default_from is None else default_from
        )
        self._http = SMSHttp("Twilio", endpoint, client)

    @classmethod
    def from_environment(cls) -> "TwilioSMS":
        return cls()

    def _credentials(self) -> tuple[str, str]:
        if not self._account:
            raise RuntimeError("Set TWILIO_ACCOUNT_SID to use Twilio SMS.")
        if not self._token:
            raise RuntimeError("Set TWILIO_AUTH_TOKEN to use Twilio SMS.")
        return self._account, self._token

    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult:
        auth = self._credentials()
        options = options or {}
        sender = options.get("from", self._sender)
        if not sender:
            raise RuntimeError("Set TWILIO_FROM_NUMBER or pass a sender number.")
        data = {"To": to, "From": sender, "Body": message}
        if (scheduled := options.get("scheduledAt")) is not None:
            if scheduled.tzinfo is None:
                scheduled = scheduled.replace(tzinfo=UTC)
            data.update(
                SendAt=scheduled.astimezone(UTC)
                .isoformat(timespec="seconds")
                .replace("+00:00", "Z"),
                ScheduleType="fixed",
            )
        if callback := options.get("callbackUrl"):
            data["StatusCallback"] = callback
        result = await self._http.request(
            "POST",
            f"/2010-04-01/Accounts/{quote(auth[0], safe='')}/Messages.json",
            auth,
            data=data,
        )
        return {
            "id": result["sid"],
            "status": _status(result.get("status", "")),
            "to": result.get("to", to),
        }

    async def get_status(self, message_id: str) -> SMSStatus:
        auth = self._credentials()
        result = await self._http.request(
            "GET",
            f"/2010-04-01/Accounts/{quote(auth[0], safe='')}/Messages/{quote(message_id, safe='')}.json",
            auth,
        )
        state: SMSStatus = {
            "id": result.get("sid", message_id),
            "status": _status(result.get("status", "")),
        }
        if state["status"] == "delivered" and (updated := result.get("date_updated")):
            state["deliveredAt"] = parsedate_to_datetime(updated).astimezone(UTC)
        if isinstance(error := result.get("error_message"), str) and error:
            state["error"] = error.replace(auth[1], "[redacted]").replace(
                auth[0], "[redacted]"
            )
        return state

    async def close(self) -> None:
        await self._http.close()
