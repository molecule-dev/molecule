"""Shared batch handling and credential-safe SMS transport errors."""

from abc import ABC, abstractmethod
from base64 import b64encode
from collections.abc import Sequence
from urllib.parse import urlencode

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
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
        self._client = client
        self._private = PrivateEndpoint(15) if client is None else None

    async def request(
        self,
        method: str,
        path: str,
        auth: tuple[str, str],
        *,
        data: dict[str, str] | None = None,
        json: dict[str, object] | None = None,
    ) -> dict:
        try:
            if self._private is not None:
                authorization = b64encode(":".join(auth).encode()).decode()
                headers = {
                    "Accept": "application/json",
                    "Authorization": f"Basic {authorization}",
                }
                content = None
                if json is not None:
                    headers["Content-Type"] = "application/json"
                    content = encode_payload(json)
                elif data is not None:
                    headers["Content-Type"] = "application/x-www-form-urlencoded"
                    content = urlencode(data).encode()
                response = await self._private.request(
                    method,
                    self.base_url + path,
                    content,
                    headers,
                )
            else:
                assert self._client is not None
                response = await self._client.request(
                    method,
                    self.base_url + path,
                    auth=auth,
                    data=data,
                    json=json,
                    headers={"Accept": "application/json"},
                    follow_redirects=False,
                )
        except (httpx.RequestError, httpx.InvalidURL, TimeoutError) as error:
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
        if self._private is not None:
            await self._private.close()
