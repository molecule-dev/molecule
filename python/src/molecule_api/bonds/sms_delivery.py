"""Shared batch handling and credential-safe SMS transport errors."""

from abc import ABC, abstractmethod
from collections.abc import Sequence

import httpx

from molecule_api.sms import BulkSMSMessage, BulkSMSResult, SMSOptions, SMSResult


class BatchSMS(ABC):
    @abstractmethod
    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult: ...

    async def send_bulk(self, messages: Sequence[BulkSMSMessage]) -> BulkSMSResult:
        results: list[SMSResult] = []
        for item in messages:
            try:
                result = await self.send(
                    item["to"], item["message"], item.get("options")
                )
            except Exception:  # noqa: BLE001 - malformed or rejected recipients must leave the rest of the batch deliverable
                result = {"id": "", "status": "failed", "to": item["to"]}
            results.append(result)
        failed = sum(result["status"] == "failed" for result in results)
        return {
            "results": results,
            "total": len(results),
            "successful": len(results) - failed,
            "failed": failed,
        }


class SMSHttp:
    def __init__(
        self, vendor: str, base_url: str, client: httpx.AsyncClient | None = None
    ) -> None:
        self.vendor = vendor
        self.base_url = base_url.rstrip("/")
        self.client = (
            client
            if client is not None
            else httpx.AsyncClient(timeout=15, follow_redirects=False)
        )
        self._owns_client = client is None

    async def request(
        self,
        method: str,
        path: str,
        auth: tuple[str, str],
        *,
        data: dict[str, str] | None = None,
    ) -> dict:
        try:
            response = await self.client.request(
                method,
                self.base_url + path,
                auth=auth,
                data=data,
                headers={"Accept": "application/json"},
                follow_redirects=False,
            )
        except httpx.RequestError as error:
            raise RuntimeError(
                f"{self.vendor} SMS request failed ({type(error).__name__})."
            ) from None
        if not response.is_success:
            raise RuntimeError(
                f"{self.vendor} SMS request returned HTTP {response.status_code}."
            )
        try:
            body = response.json()
        except ValueError:
            raise RuntimeError(f"{self.vendor} SMS returned invalid JSON.") from None
        if not isinstance(body, dict):
            raise TypeError(f"{self.vendor} SMS returned an invalid response.")
        return body

    async def close(self) -> None:
        if self._owns_client:
            await self.client.aclose()
