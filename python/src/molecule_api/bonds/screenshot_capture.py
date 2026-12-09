"""Shared screenshot source and capture budget validation."""

from collections.abc import Mapping
from dataclasses import dataclass
from math import isfinite
from typing import cast
from urllib.parse import urlsplit

from molecule_api.screenshots import CaptureSource, ScreenshotFormat, ScreenshotOptions

MAX_FULL_PAGE_HEIGHT = 20_000
MAX_PIXELS = 25_000_000
MAX_RESULT_BYTES = 12 * 1024 * 1024


class ScreenshotInputError(ValueError):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class CapturePlan:
    url: str | None
    html: str | None
    width: int
    height: int
    scale: float
    full_page: bool
    format: ScreenshotFormat
    quality: int
    delay_ms: int

    def check_budget(self, height: int) -> None:
        if self.width * height * self.scale**2 > MAX_PIXELS:
            raise ScreenshotInputError(
                f"The capture is {self.width}×{height} at scale {self.scale:g} — "
                f"over the {MAX_PIXELS}-pixel budget. Reduce the viewport or the scale."
            )


def _characters(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _integer(
    options: Mapping[str, object], key: str, default: int, minimum: int, maximum: int
) -> int:
    value = options.get(key, default)
    if type(value) is int and minimum <= value <= maximum:
        return value
    if type(value) is float and minimum <= value <= maximum and value.is_integer():
        return int(value)
    raise ScreenshotInputError(
        f'"options.{key}" must be an integer from {minimum} to {maximum}.'
    )


def plan_capture(
    source: CaptureSource, options: ScreenshotOptions | None, *, hosted: bool = False
) -> CapturePlan:
    if not isinstance(source, Mapping):
        raise ScreenshotInputError('Pass exactly one of "url" or "html".')
    url, html = source.get("url"), source.get("html")
    if (url is None) == (html is None):
        raise ScreenshotInputError('Pass exactly one of "url" or "html".')
    if url is not None:
        if not isinstance(url, str):
            raise ScreenshotInputError('"url" must be text.')
        if not hosted:
            url = url.strip()
        if not 1 <= _characters(url) <= 2048:
            raise ScreenshotInputError('"url" must be 1-2048 characters.')
        try:
            target = urlsplit(url)
            absolute = target.scheme in {"http", "https"} and bool(target.hostname)
        except ValueError:
            absolute = False
        if not absolute:
            raise ScreenshotInputError('"url" must be an absolute http(s) URL.')
    if html is not None:
        if not isinstance(html, str) or not html:
            raise ScreenshotInputError('"html" must be non-empty text.')
        if _characters(html) > 2_000_000:
            raise ScreenshotInputError('"html" is over 2000000 characters.', 413)
    if options is not None and not isinstance(options, Mapping):
        raise ScreenshotInputError('"options" must be an object.')
    values: Mapping[str, object] = options if options is not None else {}
    width = _integer(values, "width", 1280, 16, 3840)
    height = _integer(values, "height", 800, 16, 3840)
    scale = values.get("scale", 1)
    if (
        not isinstance(scale, (float, int))
        or isinstance(scale, bool)
        or not 1 <= scale <= 3
        or not isfinite(scale)
    ):
        raise ScreenshotInputError('"options.scale" must be a number from 1 to 3.')
    format = values.get("format", "png")
    if format not in ("png", "jpeg"):
        raise ScreenshotInputError('"options.format" must be "png" or "jpeg".')
    quality = _integer(values, "quality", 80, 1, 100)
    full_page = values.get("fullPage", False)
    if not isinstance(full_page, bool):
        raise ScreenshotInputError('"options.fullPage" must be a boolean.')
    delay = _integer(values, "delayMs", 0, 0, 5000)
    plan = CapturePlan(
        url,
        html,
        width,
        height,
        scale,
        full_page,
        cast(ScreenshotFormat, format),
        quality,
        delay,
    )
    if hosted and options is not None and full_page:
        plan.check_budget(MAX_FULL_PAGE_HEIGHT)
    elif not full_page:
        plan.check_budget(height)
    return plan
