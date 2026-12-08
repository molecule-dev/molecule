"""App-scoped readable web content contracts and validation."""

from collections.abc import Mapping
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

import httpx

from molecule_api.bond import BondRegistry

BOND_TYPE = "web-content"
MAX_URL_CHARS = 2048
MAX_HTML_CHARS = 2_000_000
MAX_CONTENT_CHARS = 500_000
MAX_LINKS = 200
MAX_SETTLE_MS = 5000

type WebContentFormat = Literal["markdown", "text"]
type WebContentMode = Literal["raw", "browser"]


class WebContentSource(TypedDict, total=False):
    url: str
    html: str
    baseUrl: str


class WebContentOptions(TypedDict, total=False):
    mode: WebContentMode
    format: WebContentFormat
    includeLinks: bool
    settleMs: int


class WebContentLink(TypedDict):
    url: str
    text: str


class WebContentResult(TypedDict):
    content: str
    format: WebContentFormat
    truncated: bool
    bytes: int
    url: NotRequired[str]
    finalUrl: NotRequired[str]
    statusCode: NotRequired[int]
    contentType: NotRequired[str]
    title: NotRequired[str]
    description: NotRequired[str]
    links: NotRequired[list[WebContentLink]]


class WebContentTooLarge(ValueError):
    """A document exceeded the supported size."""


def validate_content_url(value: str, field: str = "url") -> httpx.URL:
    try:
        parsed = httpx.URL(value)
    except httpx.InvalidURL:
        raise ValueError(f'"{field}" must be an absolute http(s) URL.') from None
    if parsed.scheme not in ("http", "https") or not parsed.host or parsed.userinfo:
        raise ValueError(
            f'"{field}" must be an absolute http(s) URL without credentials.'
        )
    return parsed.copy_with(fragment=None)


def validate_source(
    raw: object, *, fetch: bool, hosted: bool = False
) -> WebContentSource:
    if not isinstance(raw, Mapping):
        raise TypeError('Pass exactly one of "url" or "html".')
    field, other = ("url", "html") if fetch else ("html", "url")
    value, base = raw.get(field), raw.get("baseUrl")
    if not isinstance(value, str) or other in raw:
        raise ValueError('Pass exactly one of "url" or "html".')
    source: WebContentSource = {}
    if isinstance(base, str) and base:
        validate_content_url(base, "baseUrl")
        source["baseUrl"] = base
    elif "baseUrl" in raw and (base != "" or hosted):
        raise ValueError(
            '"baseUrl" must be an absolute http(s) URL without credentials.'
        )
    if fetch:
        url = value.strip()
        original = value if hosted else url
        length = len(original.encode("utf-16-le", errors="surrogatepass")) // 2
        if not 1 <= length <= MAX_URL_CHARS:
            raise ValueError(f'"url" must be 1-{MAX_URL_CHARS} characters.')
        validate_content_url(url)
        source["url"] = original
    else:
        if not value:
            raise ValueError('"html" must be non-empty text.')
        length = len(value.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > MAX_HTML_CHARS:
            raise WebContentTooLarge(
                f'"html" is {length} characters. The limit is {MAX_HTML_CHARS}.'
            )
        source["html"] = value
    return source


def validate_options(raw: object) -> WebContentOptions:
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise TypeError('"options" must be an object.')
    options: WebContentOptions = {}
    if "mode" in raw:
        mode = raw["mode"]
        if mode not in ("raw", "browser"):
            raise ValueError('"options.mode" must be "raw" or "browser".')
        options["mode"] = mode
    if "format" in raw:
        output = raw["format"]
        if output not in ("markdown", "text"):
            raise ValueError('"options.format" must be "markdown" or "text".')
        options["format"] = output
    if "includeLinks" in raw:
        include_links = raw["includeLinks"]
        if not isinstance(include_links, bool):
            raise TypeError('"options.includeLinks" must be a boolean.')
        options["includeLinks"] = include_links
    if "settleMs" in raw:
        settle = raw["settleMs"]
        if (
            type(settle) not in (int, float)
            or not 0 <= settle <= MAX_SETTLE_MS
            or int(settle) != settle
        ):
            raise ValueError(
                f'"options.settleMs" must be an integer from 0 to {MAX_SETTLE_MS}.'
            )
        options["settleMs"] = int(settle)
    return options


@runtime_checkable
class WebContentProvider(Protocol):
    async def fetch(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult: ...
    async def extract(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult: ...


class WebContent:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: WebContentProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> WebContentProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, WebContentProvider):
            raise TypeError("The web-content bond must implement WebContentProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def fetch_content(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        return await self.get_provider().fetch(source, options)

    async def extract_content(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        return await self.get_provider().extract(source, options)
