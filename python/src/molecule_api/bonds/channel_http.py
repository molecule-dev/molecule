"""Read vendor JSON without logging authentication headers or endpoint tokens."""

from collections.abc import Mapping
from datetime import UTC, datetime

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload


def header_value(headers: Mapping[str, str], key: str) -> str | None:
    if key in headers:
        return headers[key]
    return next((value for name, value in headers.items() if name.lower() == key), None)


def record(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def timestamp(value: object, *, divisor: int = 1) -> datetime:
    if value is not None and not isinstance(value, bool):
        try:
            return datetime.fromtimestamp(float(value) / divisor, UTC)
        except (ValueError, TypeError, OSError, OverflowError):
            pass
    return datetime.now(UTC)


class ChannelHttp:
    def __init__(self, vendor: str, endpoint: str, timeout: float) -> None:
        self._vendor = vendor
        self._endpoint = endpoint.rstrip("/")
        self._transport = PrivateEndpoint(timeout)

    async def post(
        self, path: str, body: object, headers: Mapping[str, str] | None = None
    ) -> dict:
        try:
            result = await self._transport.post(
                self._endpoint + path, encode_payload(body), headers
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise RuntimeError(
                f"{self._vendor} channel request failed ({type(error).__name__})."
            ) from None
        if not result.is_success:
            raise RuntimeError(
                f"{self._vendor} channel request returned HTTP {result.status_code}."
            )
        try:
            data = result.json()
        except ValueError:
            raise RuntimeError(
                f"{self._vendor} channel returned invalid JSON."
            ) from None
        if not isinstance(data, dict):
            raise TypeError(f"{self._vendor} channel returned an invalid response.")
        return data

    async def close(self) -> None:
        await self._transport.close()
