"""Send SMS through Vonage's legacy REST endpoint and callback receipts."""

import os

import httpx

from molecule_api.bonds.sms_delivery import BatchSMS, SMSHttp
from molecule_api.secrets import SecretDefinition
from molecule_api.sms import SMSOptions, SMSResult, SMSStatus


class VonageSMS(BatchSMS):
    secret_definitions = (
        SecretDefinition(
            "VONAGE_API_KEY",
            "API key from the Vonage Dashboard.",
            help_url="https://dashboard.nexmo.com/",
        ),
        SecretDefinition(
            "VONAGE_API_SECRET",
            "API secret from the Vonage Dashboard.",
            help_url="https://dashboard.nexmo.com/",
        ),
        SecretDefinition(
            "VONAGE_FROM_NUMBER", "Vonage sender number or alphanumeric sender ID."
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        api_secret: str | None = None,
        default_from: str | None = None,
        *,
        endpoint: str = "https://rest.nexmo.com",
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._key = os.getenv("VONAGE_API_KEY") if api_key is None else api_key
        self._secret = (
            os.getenv("VONAGE_API_SECRET") if api_secret is None else api_secret
        )
        self._sender = (
            os.getenv("VONAGE_FROM_NUMBER") if default_from is None else default_from
        )
        self._http = SMSHttp("Vonage", endpoint, client)

    @classmethod
    def from_environment(cls) -> "VonageSMS":
        return cls()

    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult:
        if not self._key:
            raise RuntimeError("Set VONAGE_API_KEY to use Vonage SMS.")
        if not self._secret:
            raise RuntimeError("Set VONAGE_API_SECRET to use Vonage SMS.")
        options = options or {}
        sender = options.get("from", self._sender)
        if not sender:
            raise RuntimeError("Set VONAGE_FROM_NUMBER or pass a sender number.")
        if options.get("scheduledAt") is not None:
            raise ValueError("Vonage SMS requires a job scheduler for future delivery.")

        fields: dict[str, object] = {"to": to, "from": sender, "text": message}
        if callback := options.get("callbackUrl"):
            fields.update({"callback": callback, "status-report-req": True})
        result = await self._http.request(
            "POST", "/sms/json", (self._key, self._secret), json=fields
        )
        messages = result.get("messages", [])
        if not messages:
            raise ValueError("Vonage SMS returned an empty delivery response.")
        if any(not isinstance(message, dict) for message in messages):
            raise ValueError("Vonage SMS returned an invalid delivery response.")
        rejected = next(
            (message for message in messages if message.get("status") != "0"), None
        )
        if rejected is not None:
            status = str(rejected.get("status", ""))
            code = (
                f" (code {status})"
                if status.isascii() and status.isdecimal() and len(status) < 6
                else ""
            )
            raise RuntimeError(f"Vonage rejected the SMS{code}.")
        delivered = messages[0]
        identifier = delivered.get("messageId")
        if identifier is None:
            identifier = delivered.get("message-id") or ""
        destination = delivered.get("to")
        return {
            "id": identifier,
            "status": "queued",
            "to": to if destination is None else destination,
        }

    async def get_status(self, message_id: str) -> SMSStatus:
        raise NotImplementedError(
            "Vonage SMS uses callbackUrl delivery receipts in place of polling."
        )

    async def close(self) -> None:
        await self._http.close()
