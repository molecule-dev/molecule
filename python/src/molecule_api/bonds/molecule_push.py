"""Molecule hosted Web Push delivery and VAPID public key discovery."""

import asyncio
import os
from collections.abc import Mapping, Sequence
from typing import NoReturn

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import (
    DEFAULT_SERVICES_URL,
    MOLECULE_API_KEY_DEFINITION,
    SERVICE_ERROR_KEYS,
    MoleculeServiceError,
    validate_services_url,
)
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.push_notifications import (
    NotificationPayload,
    PushDeliveryError,
    PushSubscription,
    SendManyResult,
    SendOptions,
    SendResult,
    VapidConfig,
    send_batch,
)

PUSH_SERVICE_LIMITS = {
    "maxPayloadChars": 3072,
    "maxKeyChars": 512,
    "maxEndpointChars": 2048,
}
_INVALID_INPUT = "hostedServices.error.invalidInput"
_TOO_LARGE = "hostedServices.error.inputTooLarge"
_HINTS = {
    400: "Verify the browser subscription and push payload.",
    401: "Check MOLECULE_API_KEY and its broker or broker:push-notifications scope.",
    402: "The project's push notification allowance is exhausted.",
    413: "The serialized push payload exceeded the hosted limit.",
    429: "The project is sending too many notifications. Retry after the rate limit.",
    503: "The push notification service is temporarily unavailable.",
}


def _length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _validate_input(
    subscription: PushSubscription, payload: NotificationPayload
) -> None:
    endpoint = (
        subscription.get("endpoint") if isinstance(subscription, Mapping) else None
    )
    if not isinstance(endpoint, str) or not endpoint:
        raise MoleculeServiceError(
            "The push subscription requires an endpoint.", 400, _INVALID_INPUT
        )
    if _length(endpoint) > PUSH_SERVICE_LIMITS["maxEndpointChars"]:
        raise MoleculeServiceError("The push endpoint is too long.", 413, _TOO_LARGE)
    keys = subscription.get("keys")
    if not isinstance(keys, Mapping) or not all(
        isinstance(keys.get(key), str) and keys[key] for key in ("p256dh", "auth")
    ):
        raise MoleculeServiceError(
            "The push subscription requires both browser keys.", 400, _INVALID_INPUT
        )
    if any(
        _length(keys[key]) > PUSH_SERVICE_LIMITS["maxKeyChars"]
        for key in ("p256dh", "auth")
    ):
        raise MoleculeServiceError(
            "A push subscription key is too long.", 413, _TOO_LARGE
        )
    if (
        not isinstance(payload, Mapping)
        or not isinstance(payload.get("title"), str)
        or not payload["title"]
    ):
        raise MoleculeServiceError(
            "The push payload requires a title.", 400, _INVALID_INPUT
        )
    try:
        serialized = encode_payload(payload).decode()
    except (TypeError, ValueError, RecursionError):
        raise MoleculeServiceError(
            "The push payload must be valid JSON.", 400, _INVALID_INPUT
        ) from None
    if _length(serialized) > PUSH_SERVICE_LIMITS["maxPayloadChars"]:
        raise MoleculeServiceError(_HINTS[413], 413, _TOO_LARGE)


def _delivery_result(payload: Mapping[str, object]) -> SendResult:
    status, headers, body = (
        payload.get("statusCode"),
        payload.get("headers"),
        payload.get("body"),
    )
    if type(status) is not int or not 100 <= status <= 599:
        raise MoleculeServiceError(
            "The push service returned an invalid delivery status.", 502
        )
    return {
        "statusCode": status,
        "headers": {
            key: value
            for key, value in headers.items()
            if isinstance(key, str) and isinstance(value, str)
        }
        if isinstance(headers, Mapping)
        else {},
        "body": body if isinstance(body, str) else "",
    }


class MoleculePush:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        endpoint = (
            services_url
            if services_url is not None
            else os.getenv("MOLECULE_SERVICES_URL", DEFAULT_SERVICES_URL)
        )
        self._http = JsonHttpClient(
            validate_services_url(endpoint),
            timeout=timeout_ms / 1000,
            known_error_codes=SERVICE_ERROR_KEYS,
            error_code_fields=("errorKey", "code"),
        )
        self._public_key: str | None = None
        self._public_key_request: asyncio.Task[str] | None = None

    def configure(self, config: VapidConfig | None = None) -> None:
        """The hosted service manages its own VAPID configuration."""

    async def _request(
        self, operation: str, body: Mapping[str, object]
    ) -> Mapping[str, object]:
        if not self._key:
            raise MoleculeServiceError(
                "Set MOLECULE_API_KEY to use Molecule push notifications.",
                401,
                "hostedServices.error.tokenInvalid",
            )
        try:
            _, payload = await self._http.post(
                f"push/{operation}", body, {"Authorization": f"Bearer {self._key}"}
            )
        except VendorError as error:
            status = error.status or 502
            message = _HINTS.get(
                status, f"The hosted push service returned HTTP {status}."
            )
            raise MoleculeServiceError(
                message,
                status,
                error.vendor_code,
                retry_after_seconds=error.retry_after_seconds,
            ) from None
        except (TypeError, ValueError, RecursionError):
            raise MoleculeServiceError(
                "The hosted push request could not be sent.", 502
            ) from None
        if not isinstance(payload, Mapping):
            raise MoleculeServiceError(
                "The hosted push service returned an invalid response.", 502
            )
        return payload

    async def send(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> SendResult:
        _validate_input(subscription, payload)
        fields: dict[str, object] = {"subscription": subscription, "payload": payload}
        if options is not None:
            fields["options"] = options
        result = _delivery_result(await self._request("send", fields))
        if not 200 <= result["statusCode"] < 300:
            raise PushDeliveryError(result)
        return result

    async def send_many(
        self,
        subscriptions: Sequence[PushSubscription],
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> list[SendManyResult]:
        return await send_batch(self.send, subscriptions, payload, options)

    def get_public_key(self) -> str | None:
        return self._public_key

    async def _load_public_key(self) -> str:
        response = await self._request("vapid-key", {})
        key = response.get("publicKey")
        if not isinstance(key, str) or not key:
            raise MoleculeServiceError(
                "The hosted push service returned no public VAPID key.", 502
            )
        self._public_key = key
        return key

    def _key_request_done(self, task: asyncio.Task[str]) -> None:
        self._public_key_request = None
        if not task.cancelled():
            # A shared lookup can outlive all of its callers.
            task.exception()

    async def fetch_public_key(self) -> str:
        if self._public_key is not None:
            return self._public_key
        task = self._public_key_request
        if task is None:
            task = asyncio.create_task(self._load_public_key())
            self._public_key_request = task
            task.add_done_callback(self._key_request_done)
        return await asyncio.shield(task)

    def generate_vapid_keys(self) -> NoReturn:
        raise MoleculeServiceError(
            "Hosted push uses its own VAPID identity. Use the self-hosted provider to generate keys.",
            400,
            _INVALID_INPUT,
        )
