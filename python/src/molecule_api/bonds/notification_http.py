"""Bounded HTTP delivery without logging embedded endpoint credentials."""

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.notifications import NotificationResult


class NotificationHttp:
    def __init__(self, url: str | None, timeout: float) -> None:
        self._url = url
        self._endpoint = PrivateEndpoint(timeout)

    async def post(
        self,
        name: str,
        body: bytes,
        headers: dict[str, str] | None = None,
        *,
        missing_url_message: str | None = None,
    ) -> NotificationResult:
        if not self._url:
            return {
                "success": False,
                "error": missing_url_message or f"{name} URL not configured.",
            }
        try:
            response = await self._endpoint.post(
                self._url, body, headers, read_body=False
            )
        except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError) as error:
            return {
                "success": False,
                "error": f"{name} request failed ({type(error).__name__}).",
            }
        if not response.is_success:
            return {
                "success": False,
                "error": f"{name} returned HTTP {response.status_code}",
            }
        return {"success": True}

    async def close(self) -> None:
        await self._endpoint.close()
