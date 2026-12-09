"""Binary and JSON Docker Engine requests over an explicitly configured socket."""

import asyncio
import json
import logging
import os
import re
from collections.abc import Mapping
from typing import Any

import httpx

_MAX_DOCKER_BODY = 64 * 1024 * 1024
_LOGGER = logging.getLogger(__name__)


class DockerSandboxError(RuntimeError):
    def __init__(
        self, operation: str, status: int | None, *, transient: bool = False
    ) -> None:
        super().__init__(
            f"Docker sandbox {operation} failed"
            + (f" (HTTP {status})" if status else "")
        )
        self.status = status
        self.transient = transient


class SandboxDockerEngine:
    def __init__(
        self,
        socket_path: str | None,
        *,
        api_version: str = "v1.47",
        host: str | None = None,
        port: int = 2375,
        ambient_endpoint: bool = False,
    ) -> None:
        if not re.fullmatch(r"v1\.[0-9]+", api_version):
            raise ValueError("Invalid Docker API version")
        self.version = api_version
        self.daemon_is_local = host is None
        self._socket_path = socket_path
        self._host = host
        self._port = port
        self._ambient_endpoint = ambient_endpoint and not self.daemon_is_local
        self._accepted_ambient_endpoint = False
        self._client = httpx.AsyncClient(
            base_url="http://docker"
            if host is None
            else httpx.URL(scheme="http", host=host, port=port),
            transport=httpx.AsyncHTTPTransport(uds=socket_path, trust_env=False),
            trust_env=False,
            timeout=httpx.Timeout(120, connect=5),
            follow_redirects=False,
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def open_exec_stream(
        self, exec_id: str, *, tty: bool
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        """Connect an attached Docker exec stream and leave its I/O socket open."""
        self._ensure_endpoint_safety()
        if not re.fullmatch(r"[0-9a-f]{12,64}", exec_id):
            raise ValueError("Invalid Docker exec identifier")
        stream = None
        try:
            async with asyncio.timeout(15):
                if self._socket_path:
                    stream = await asyncio.open_unix_connection(self._socket_path)
                else:
                    stream = await asyncio.open_connection(self._host, self._port)
                reader, writer = stream
                body = json.dumps(
                    {"Detach": False, "Tty": tty}, separators=(",", ":")
                ).encode("ascii")
                writer.write(
                    (
                        f"POST /{self.version}/exec/{exec_id}/start HTTP/1.1\r\n"
                        "Host: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n"
                        f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n"
                    ).encode("ascii")
                    + body
                )
                await writer.drain()
                response = (await reader.readuntil(b"\r\n\r\n")).lower()
                status = int(response.split(b" ", 2)[1])
                if status != 101 and not (
                    status == 200
                    and b"application/vnd.docker.raw-stream" in response
                    and b"transfer-encoding:" not in response
                ):
                    raise DockerSandboxError("attach exec stream", status)
                return reader, writer
        except BaseException:
            if stream is not None:
                stream[1].close()
            raise

    def _ensure_endpoint_safety(self) -> None:
        if (
            not self._ambient_endpoint
            or self._accepted_ambient_endpoint
            or os.getenv("NODE_ENV") != "production"
        ):
            return
        if os.getenv("MOL_DOCKER_ALLOW_PLAIN_TCP") not in {"1", "true"}:
            raise ValueError(
                "DOCKER_HOST selects an unencrypted TCP endpoint in production"
            )
        self._accepted_ambient_endpoint = True
        _LOGGER.warning(
            "Docker control traffic uses an explicitly accepted unencrypted TCP endpoint"
        )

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
        self._ensure_endpoint_safety()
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
        except httpx.HTTPError as error:
            raise DockerSandboxError(
                operation, None, transient=isinstance(error, httpx.TransportError)
            ) from None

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
        payload = await self.bytes(
            method, path, operation, body=body, params=params, acceptable=acceptable
        )
        try:
            return json.loads(payload) if payload else None
        except ValueError:
            raise DockerSandboxError(f"{operation} JSON", None) from None
