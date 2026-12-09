"""Chromium lifecycle and restricted network access for document rendering."""

import os
import shutil
from asyncio import Lock, timeout
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from urllib.parse import urldefrag, urljoin, urlsplit

import httpcore
from playwright.async_api import (
    Browser,
    Page,
    Playwright,
    Route,
    ViewportSize,
    async_playwright,
)
from playwright.async_api import Error as PlaywrightError

from molecule_api.bonds.public_network import PublicAddressError, PublicNetwork
from molecule_api.config import parse_config_number

_OFFLINE_SCHEMES = {"data", "blob", "about"}
_RENDER_HEADERS = {
    "content-type",
    "content-encoding",
    "content-security-policy",
    "cross-origin-embedder-policy",
    "cross-origin-opener-policy",
    "cross-origin-resource-policy",
    "location",
    "access-control-allow-origin",
    "x-content-type-options",
}
_MAX_RESOURCE_BYTES = 8 * 1024 * 1024
_REDIRECTS = {301, 302, 303, 307, 308}


@dataclass(frozen=True)
class ChromiumConfig:
    executable_path: str | None = None
    headless: bool = True
    launch_args: tuple[str, ...] = ()
    timeout_ms: float = 30_000
    reuse_browser: bool = True
    allow_private_networks: bool = False


@dataclass(frozen=True)
class _Asset:
    url: str
    status: int
    headers: dict[str, str]
    body: bytes

    async def fulfill(self, route: Route) -> None:
        await route.fulfill(status=self.status, headers=self.headers, body=self.body)


async def _fetch(
    pool: httpcore.AsyncConnectionPool, url: str, method: str, timeout_seconds: float
) -> _Asset:
    async with timeout(timeout_seconds):
        for _ in range(21):
            parsed = urlsplit(url)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.hostname
                or parsed.username is not None
                or method not in {"GET", "HEAD"}
            ):
                raise ValueError("The browser target must be an HTTP(S) resource.")
            async with pool.stream(
                method, urldefrag(url).url, headers={"accept-encoding": "identity"}
            ) as upstream:
                headers = {
                    name.decode().lower(): value.decode("latin-1")
                    for name, value in upstream.headers
                    if name.decode().lower() in _RENDER_HEADERS
                }
                if upstream.status in _REDIRECTS and headers.get("location"):
                    url = urljoin(url, headers["location"])
                    continue
                body = bytearray()
                async for chunk in upstream.aiter_stream():
                    if len(body) + len(chunk) > _MAX_RESOURCE_BYTES:
                        raise ValueError("The browser resource exceeds the byte limit.")
                    body.extend(chunk)
                return _Asset(url, upstream.status, headers, bytes(body))
    raise ValueError("The browser resource exceeds the redirect limit.")


async def _asset(
    route: Route, pool: httpcore.AsyncConnectionPool, timeout_seconds: float
) -> None:
    try:
        url = route.request.url
        if urlsplit(url).scheme in _OFFLINE_SCHEMES:
            await route.continue_()
            return
        response = await _fetch(pool, url, route.request.method, timeout_seconds)
        await response.fulfill(route)
    except (
        TimeoutError,
        OSError,
        httpcore.NetworkError,
        httpcore.ProtocolError,
        PublicAddressError,
        ValueError,
        PlaywrightError,
    ):
        with suppress(PlaywrightError):
            await route.abort("blockedbyclient")


class Chromium:
    def __init__(self, config: ChromiumConfig) -> None:
        self.config = config
        self._lock = Lock()
        self._playwright: Playwright | None = None
        self._cached: Browser | None = None

    async def _open(self) -> tuple[Playwright, Browser]:
        executable = (
            self.config.executable_path
            or os.getenv("CHROMIUM_EXECUTABLE_PATH")
            or shutil.which("chromium")
            or shutil.which("google-chrome")
        )
        launch_timeout = parse_config_number(
            os.getenv("CHROMIUM_LAUNCH_TIMEOUT_MS", "")
        )
        runner = await async_playwright().start()
        try:
            browser = await runner.chromium.launch(
                executable_path=executable,
                headless=self.config.headless,
                timeout=(
                    launch_timeout
                    if launch_timeout is not None
                    and 0 < launch_timeout <= 2_147_483_647
                    else self.config.timeout_ms
                ),
                args=[
                    *self.config.launch_args,
                    "--disable-background-networking",
                    "--disable-quic",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                    "--proxy-server=http://127.0.0.1:9",
                    "--proxy-bypass-list=<-loopback>",
                ],
            )
        except BaseException:
            await runner.stop()
            raise
        return runner, browser

    @asynccontextmanager
    async def _browser(self) -> AsyncIterator[Browser]:
        if not self.config.reuse_browser:
            runner, browser = await self._open()
            try:
                yield browser
            finally:
                try:
                    await browser.close()
                finally:
                    await runner.stop()
            return
        async with self._lock:
            if self._cached is None or not self._cached.is_connected():
                await self._close()
                self._playwright, self._cached = await self._open()
            browser = self._cached
        yield browser

    async def _close(self) -> None:
        browser, runner = self._cached, self._playwright
        self._cached = self._playwright = None
        try:
            if browser is not None:
                await browser.close()
        finally:
            if runner is not None:
                await runner.stop()

    async def close(self) -> None:
        async with self._lock:
            await self._close()

    @asynccontextmanager
    async def page(
        self,
        *,
        java_script_enabled: bool = False,
        viewport: ViewportSize | None = None,
        scale: float = 1,
        navigate_to: str | None = None,
    ) -> AsyncIterator[Page]:
        async with self._browser() as browser:
            session = await browser.new_context(
                java_script_enabled=java_script_enabled,
                service_workers="block",
                accept_downloads=False,
                viewport=viewport,
                device_scale_factor=scale,
            )
            try:
                await session.route_web_socket(
                    "**/*", lambda websocket: websocket.close()
                )
                async with httpcore.AsyncConnectionPool(
                    network_backend=None
                    if self.config.allow_private_networks
                    else PublicNetwork(),
                    max_connections=12,
                    max_keepalive_connections=0,
                ) as network:

                    async def intercept(route: Route) -> None:
                        await _asset(route, network, self.config.timeout_ms / 1000)

                    await session.route("**/*", intercept)
                    page = await session.new_page()
                    page.set_default_timeout(self.config.timeout_ms)
                    if navigate_to is not None:
                        # Resolve redirects inside the restricted client before Chromium
                        # sets the final document URL and resolves relative references.
                        landing = await _fetch(
                            network, navigate_to, "GET", self.config.timeout_ms / 1000
                        )

                        async def serve_landing(route: Route) -> None:
                            await landing.fulfill(route)

                        await page.route("**/*", serve_landing, times=1)
                        await page.goto(landing.url, wait_until="load")
                    yield page
            finally:
                await session.close()
