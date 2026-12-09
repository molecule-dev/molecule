"""Local Chromium screenshot provider using Playwright's Python adapter."""

from asyncio import sleep, timeout
from math import floor, isfinite
from urllib.parse import urlsplit

from playwright.async_api import FloatRect

from molecule_api.bonds.chromium import Chromium, ChromiumConfig
from molecule_api.bonds.public_network import PublicAddressError
from molecule_api.bonds.screenshot_capture import (
    MAX_FULL_PAGE_HEIGHT,
    MAX_PIXELS,
    ScreenshotInputError,
    plan_capture,
)
from molecule_api.public_ip import resolve_public_addresses
from molecule_api.screenshots import CaptureSource, ScreenshotOptions

PuppeteerScreenshotsConfig = ChromiumConfig


def image_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) >= 24 and data.startswith(b"\x89PNG\r\n\x1a\n"):
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if not data.startswith(b"\xff\xd8"):
        return None
    offset = 2
    while offset + 9 < len(data):
        if data[offset] != 0xFF or data[offset + 1] == 0xFF:
            offset += 1
            continue
        marker = data[offset + 1]
        if marker in (0xD9, 0xDA):
            return None
        if 0xD0 <= marker <= 0xD8 or marker == 1:
            offset += 2
            continue
        length = int.from_bytes(data[offset + 2 : offset + 4], "big")
        if length < 2 or offset + length + 2 > len(data):
            return None
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7) and length >= 8:
            return (
                int.from_bytes(data[offset + 7 : offset + 9], "big"),
                int.from_bytes(data[offset + 5 : offset + 7], "big"),
            )
        offset += 2 + length
    return None


class PuppeteerScreenshots:
    def __init__(self, config: PuppeteerScreenshotsConfig | None = None) -> None:
        self.config = config or PuppeteerScreenshotsConfig()
        self._chromium = Chromium(self.config)

    async def capture(
        self, source: CaptureSource, options: ScreenshotOptions | None = None
    ) -> bytes:
        plan = plan_capture(source, options)
        if plan.url is not None:
            target = urlsplit(plan.url)
            if target.username is not None or target.password is not None:
                raise ValueError("Screenshot URLs cannot include credentials.")
            if not self.config.allow_private_networks:
                async with timeout(self.config.timeout_ms / 1000):
                    if not await resolve_public_addresses(target.hostname or ""):
                        raise PublicAddressError(
                            "Screenshot URL requires a public address."
                        )
        async with self._chromium.page(
            java_script_enabled=True,
            viewport={"width": plan.width, "height": plan.height},
            scale=plan.scale,
            navigate_to=plan.url,
        ) as page:
            if plan.html is not None:
                await page.set_content(plan.html, wait_until="load")
            if plan.delay_ms:
                await sleep(plan.delay_ms / 1000)
            clip: FloatRect | None = None
            if plan.full_page:
                async with timeout(self.config.timeout_ms / 1000):
                    claimed = await page.evaluate(
                        "document.documentElement.scrollHeight"
                    )
                scroll_height = plan.height
                if type(claimed) in (int, float) and isfinite(claimed):
                    scroll_height = max(1, floor(claimed))
                height = min(MAX_FULL_PAGE_HEIGHT, scroll_height)
                if plan.width * height * plan.scale**2 > MAX_PIXELS:
                    raise ScreenshotInputError(
                        f"The page is {scroll_height}px tall — a full-page capture at width "
                        f"{plan.width} and scale {plan.scale:g} is over the {MAX_PIXELS}-pixel "
                        "budget. Reduce the width or the scale."
                    )
                clip = {"x": 0, "y": 0, "width": plan.width, "height": height}
            return await page.screenshot(
                type=plan.format,
                quality=plan.quality if plan.format == "jpeg" else None,
                full_page=plan.full_page,
                clip=clip,
            )

    async def close(self) -> None:
        await self._chromium.close()
