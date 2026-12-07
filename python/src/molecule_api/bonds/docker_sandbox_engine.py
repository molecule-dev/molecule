"""Binary and JSON Docker Engine requests over an explicitly configured socket."""

import json
import re
from collections.abc import Mapping
from typing import Any

import httpx

_MAX_DOCKER_BODY = 64 * 1024 * 1024


class DockerSandboxError(RuntimeError):
    def __init__(self, operation: str, status: int | None) -> None:
        super().__init__(
            f"Docker sandbox {operation} failed"
            + (f" (HTTP {status})" if status else "")
        )
        self.status = status


class SandboxDockerEngine:
    def __init__(self, socket_path: str, *, api_version: str = "v1.47") -> None:
        if not re.fullmatch(r"v1\.[0-9]+", api_version):
            raise ValueError("Invalid Docker API version")
        self.version = api_version
        self._client = httpx.AsyncClient(
            base_url="http://docker",
            transport=httpx.AsyncHTTPTransport(uds=socket_path, trust_env=False),
            trust_env=False,
            timeout=httpx.Timeout(120, connect=5),
            follow_redirects=False,
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def bytes(
        self,
        method: str,
        path: str,
        operation: str,
        *,
        body: Mapping[str, Any] | None = None,
        content: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        params: Mapping[str, str] | None = None,
        acceptable: tuple[int, ...] = (),
        maximum: int = _MAX_DOCKER_BODY,
    ) -> bytes:
        try:
            async with self._client.stream(
                method,
                f"/{self.version}{path}",
                json=body,
                content=content,
                headers=headers,
                params=params,
            ) as response:
                if not response.is_success and response.status_code not in acceptable:
                    raise DockerSandboxError(operation, response.status_code)
                if response.status_code in acceptable:
                    return b""
                data = bytearray()
                async for part in response.aiter_bytes():
                    if len(data) + len(part) > maximum:
                        raise DockerSandboxError(f"{operation} output limit", None)
                    data.extend(part)
                return bytes(data)
        except httpx.HTTPError:
            raise DockerSandboxError(operation, None) from None

    async def json(
        self,
        method: str,
        path: str,
        operation: str,
        *,
        body: Mapping[str, Any] | None = None,
        params: Mapping[str, str] | None = None,
        acceptable: tuple[int, ...] = (),
    ) -> Any:
        try:
            payload = await self.bytes(
                method, path, operation, body=body, params=params, acceptable=acceptable
            )
            return json.loads(payload) if payload else None
        except ValueError:
            raise DockerSandboxError(f"{operation} JSON", None) from None
