"""Discover and normalize JSON oEmbed documents."""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from html import unescape
from typing import Literal, NotRequired, TypedDict, cast
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from molecule_api.config import parse_config_json
from molecule_api.js_values import js_string
from molecule_api.site_metadata import (
    HTML_ACCEPT,
    HTML_TYPES,
    FetchedText,
    HtmlHead,
    MetadataCache,
    MetadataError,
    MetadataOptions,
    cache_read,
    cache_write,
    host_resolves_to_private,
    is_host_blocked,
    is_ip_literal,
    is_private_address,
    is_private_host,
    is_private_ipv4,
    is_private_ipv6,
    resolve_url,
)
from molecule_api.site_metadata import fetch_text as _fetch_text
from molecule_api.site_metadata import validate_url as _validate_url

__all__ = [
    "DEFAULT_USER_AGENT",
    "FetchTextOptions",
    "FetchedText",
    "OEmbedError",
    "OEmbedOptions",
    "OEmbedProvider",
    "OEmbedResponse",
    "build_provider_endpoint",
    "builtin_providers",
    "discover_oembed_url",
    "fetch_text",
    "find_provider",
    "host_resolves_to_private",
    "is_host_blocked",
    "is_ip_literal",
    "is_private_address",
    "is_private_host",
    "is_private_ipv4",
    "is_private_ipv6",
    "oembed",
    "sanitize_html",
    "validate_url",
]

DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; oEmbedBot/1.0)"
_TYPES = {"photo", "video", "link", "rich"}
_NUMBERS = ("width", "height", "thumbnail_width", "thumbnail_height", "cache_age")
_SCRIPT = re.compile(
    r"<script\b[^>]*>.*?</script\s*>|</?script\b[^>]*>", re.IGNORECASE | re.DOTALL
)
_EVENT_ATTR = re.compile(
    r"\s+on[a-z]+\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s>]+)", re.IGNORECASE
)
_URL_ATTR = re.compile(
    r"(\s(?:href|src|xlink:href|action|formaction)\s*=\s*)(\"([^\"]*)\"|'([^']*)'|([^\s>]+))",
    re.IGNORECASE,
)
_SPACE = re.compile(r"[\x00-\x20\x7f]+")


class OEmbedError(MetadataError):
    pass


class OEmbedResponse(TypedDict):
    type: Literal["photo", "video", "link", "rich"]
    version: str
    title: NotRequired[str]
    author_name: NotRequired[str]
    author_url: NotRequired[str]
    provider_name: NotRequired[str]
    provider_url: NotRequired[str]
    cache_age: NotRequired[int]
    thumbnail_url: NotRequired[str]
    thumbnail_width: NotRequired[int]
    thumbnail_height: NotRequired[int]
    width: NotRequired[int]
    height: NotRequired[int]
    url: NotRequired[str]
    html: NotRequired[str]


@dataclass(frozen=True)
class OEmbedProvider:
    name: str
    match: re.Pattern[str]
    endpoint: str


class OEmbedOptions(MetadataOptions, total=False):
    cache: MetadataCache[OEmbedResponse]
    providers: Sequence[OEmbedProvider]
    maxWidth: int | float
    maxHeight: int | float


class FetchTextOptions(MetadataOptions, total=False):
    accept: str
    acceptedContentTypes: Sequence[str]


async def fetch_text(url: str, options: FetchTextOptions | None = None) -> FetchedText:
    """Fetch bounded metadata text with guarded redirects and optional media filtering."""
    options = options or {}
    accepted = options.get("acceptedContentTypes")
    return await _fetch_text(
        url,
        options,
        error=OEmbedError,
        user_agent=DEFAULT_USER_AGENT,
        maximum=262_144,
        accept=options.get("accept", "*/*"),
        accepted=tuple(value.lower() for value in accepted)
        if accepted is not None
        else None,
    )


builtin_providers = tuple(
    OEmbedProvider(name, re.compile(pattern, re.IGNORECASE), url)
    for name, pattern, url in (
        (
            "YouTube",
            r"^https?://(?:www\.)?youtube\.com/(?:watch\?|embed/|shorts/|playlist\?)",
            "https://www.youtube.com/oembed?format=json",
        ),
        (
            "YouTube",
            r"^https?://youtu\.be/",
            "https://www.youtube.com/oembed?format=json",
        ),
        (
            "Vimeo",
            r"^https?://(?:www\.)?vimeo\.com/(?:[0-9]+|channels/|groups/)",
            "https://vimeo.com/api/oembed.json",
        ),
        (
            "Twitter",
            r"^https?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/[0-9]+",
            "https://publish.twitter.com/oembed?format=json",
        ),
        (
            "SoundCloud",
            r"^https?://(?:www\.)?soundcloud\.com/",
            "https://soundcloud.com/oembed?format=json",
        ),
        (
            "Spotify",
            r"^https?://open\.spotify\.com/(?:track|album|artist|playlist|episode|show)/",
            "https://open.spotify.com/oembed",
        ),
        (
            "CodePen",
            r"^https?://codepen\.io/[^/]+/(?:pen|details|full)/",
            "https://codepen.io/api/oembed?format=json",
        ),
    )
)


def find_provider(
    url: str, providers: Sequence[OEmbedProvider] = ()
) -> OEmbedProvider | None:
    return next(
        (
            provider
            for provider in (*providers, *builtin_providers)
            if provider.match.search(url)
        ),
        None,
    )


def _dimensions(
    max_width: float | None, max_height: float | None
) -> list[tuple[str, str]]:
    return [
        (key, js_string(value))
        for key, value in (("maxwidth", max_width), ("maxheight", max_height))
        if value is not None and not isinstance(value, bool)
    ]


def _encode_query(items: list[tuple[str, str]]) -> str:
    return urlencode(items, safe="*").replace("~", "%7E")


def build_provider_endpoint(
    provider: OEmbedProvider,
    target_url: str,
    max_width: float | None = None,
    max_height: float | None = None,
) -> str:
    separator = "&" if "?" in provider.endpoint else "?"
    return (
        provider.endpoint
        + separator
        + _encode_query([("url", target_url), *_dimensions(max_width, max_height)])
    )


def discover_oembed_url(html: str, base_url: str) -> str | None:
    return resolve_url(HtmlHead(html).oembed_href, base_url)


def sanitize_html(html: str) -> str:
    def patch_url(match: re.Match[str]) -> str:
        value = match[3] or match[4] or match[5] or ""
        normalized = _SPACE.sub("", unescape(value)).lower()
        if not normalized.startswith(("javascript:", "vbscript:")):
            return match[0]
        quote = match[2][0] if match[2].startswith(('"', "'")) else ""
        return f"{match[1]}{quote}about:blank{quote}"

    return _URL_ATTR.sub(patch_url, _EVENT_ATTR.sub("", _SCRIPT.sub("", html)))


def _parse_oembed(raw: str, url: str) -> OEmbedResponse:
    try:
        obj = parse_config_json(raw)
    except (ValueError, RecursionError):
        raise OEmbedError(
            "invalid-oembed-payload", "oEmbed payload is not valid JSON", url
        ) from None
    if not isinstance(obj, dict):
        raise OEmbedError(
            "invalid-oembed-payload", "oEmbed payload is not a JSON object", url
        )
    type_ = obj.get("type")
    if not isinstance(type_, str) or type_ not in _TYPES:
        raise OEmbedError(
            "invalid-oembed-payload", "oEmbed JSON has an unsupported type", url
        )
    if not isinstance(obj.get("version"), str):
        obj["version"] = "1.0"
    html = obj.pop("html", None)
    if isinstance(html, str):
        obj["html"] = sanitize_html(html)
    for key in _NUMBERS:
        value = obj.get(key)
        if isinstance(value, str) and re.fullmatch(r"[0-9]{1,308}", value):
            obj[key] = int(value)
    return cast(OEmbedResponse, obj)


def validate_url(raw_url: str, allow_private: bool = False) -> httpx.URL:
    return _validate_url(raw_url, allow_private, OEmbedError)


def _set_dimensions(endpoint: str, dimensions: list[tuple[str, str]]) -> str:
    if not dimensions:
        return endpoint
    url = urlsplit(endpoint)
    params = parse_qsl(url.query, keep_blank_values=True)
    for key, value in dimensions:
        index = next(
            (index for index, pair in enumerate(params) if pair[0] == key), len(params)
        )
        params = [pair for pair in params if pair[0] != key]
        params.insert(index, (key, value))
    return urlunsplit(url._replace(query=_encode_query(params)))


async def oembed(url: str, options: OEmbedOptions | None = None) -> OEmbedResponse:
    options = options or {}
    cache = options.get("cache")
    if (cached := await cache_read(cache, url)) is not None:
        return cached
    validate_url(url, options.get("allowPrivateNetworks", False))
    width, height = options.get("maxWidth"), options.get("maxHeight")
    if provider := find_provider(url, options.get("providers", ())):
        endpoint = build_provider_endpoint(provider, url, width, height)
    else:
        page = await _fetch_text(
            url,
            options,
            error=OEmbedError,
            user_agent=DEFAULT_USER_AGENT,
            maximum=1_048_576,
            accept=HTML_ACCEPT,
            accepted=HTML_TYPES,
        )
        discovered = discover_oembed_url(page["body"], page["finalUrl"])
        if discovered is None:
            raise OEmbedError(
                "no-oembed-endpoint", "No oEmbed discovery link found on page", url
            )
        endpoint = _set_dimensions(discovered, _dimensions(width, height))
    result = await _fetch_text(
        endpoint,
        options,
        error=OEmbedError,
        user_agent=DEFAULT_USER_AGENT,
        maximum=262_144,
        accept="application/json,*/*;q=0.1",
        accepted=("application/json", "text/javascript", "application/javascript"),
    )
    response = _parse_oembed(result["body"], endpoint)
    await cache_write(cache, url, response, options.get("cacheTtlMs", 600_000))
    return response
