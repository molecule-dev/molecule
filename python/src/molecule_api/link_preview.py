"""Fetch and extract Open Graph, Twitter Card, and oEmbed link metadata."""

from typing import NotRequired, TypedDict, cast

import httpx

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
    fetch_text,
    host_resolves_to_private,
    is_host_blocked,
    is_ip_literal,
    is_private_address,
    is_private_host,
    is_private_ipv4,
    is_private_ipv6,
    resolve_url,
)
from molecule_api.site_metadata import validate_url as _validate_url

__all__ = [
    "DEFAULT_USER_AGENT",
    "GetLinkPreviewOptions",
    "LinkPreview",
    "LinkPreviewError",
    "fetch_html",
    "get_link_preview",
    "host_resolves_to_private",
    "is_host_blocked",
    "is_ip_literal",
    "is_private_address",
    "is_private_host",
    "is_private_ipv4",
    "is_private_ipv6",
    "parse_html",
    "resolve_url",
    "validate_url",
]

DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)"


class LinkPreviewError(MetadataError):
    pass


class LinkPreview(TypedDict):
    url: str
    title: NotRequired[str]
    description: NotRequired[str]
    image: NotRequired[str]
    siteName: NotRequired[str]
    type: NotRequired[str]
    oembedUrl: NotRequired[str]


class GetLinkPreviewOptions(MetadataOptions, total=False):
    cache: MetadataCache[LinkPreview]
    acceptedContentTypes: list[str]


def validate_url(raw_url: str, allow_private: bool = False) -> httpx.URL:
    return _validate_url(raw_url, allow_private, LinkPreviewError)


def parse_html(html: str, final_url: str) -> LinkPreview:
    head = HtmlHead(html)
    meta = head.meta.get
    title = (
        meta(("property", "og:title"))
        or meta(("name", "twitter:title"))
        or "".join(head.title).replace("\xa0", " ").strip()
    )
    description = (
        meta(("property", "og:description"))
        or meta(("name", "twitter:description"))
        or meta(("name", "description"))
    )
    image = (
        meta(("property", "og:image"))
        or meta(("property", "og:image:url"))
        or meta(("property", "og:image:secure_url"))
        or meta(("name", "twitter:image"))
        or meta(("name", "twitter:image:src"))
    )
    try:
        host = httpx.URL(final_url).host
    except httpx.InvalidURL:
        host = ""
    name = meta(("property", "og:site_name")) or (f"[{host}]" if ":" in host else host)
    values = {
        "title": title,
        "description": description,
        "image": resolve_url(image, final_url),
        "siteName": name,
        "oembedUrl": resolve_url(head.oembed_href, final_url),
    }
    return cast(
        LinkPreview,
        {
            "url": final_url,
            "type": meta(("property", "og:type")) or "website",
            **{key: value for key, value in values.items() if value},
        },
    )


async def fetch_html(
    url: str, options: GetLinkPreviewOptions | None = None
) -> FetchedText:
    options = options or {}
    content_types = options.get("acceptedContentTypes")
    return await fetch_text(
        url,
        options,
        error=LinkPreviewError,
        user_agent=DEFAULT_USER_AGENT,
        maximum=1_048_576,
        accept=HTML_ACCEPT,
        accepted=HTML_TYPES
        if content_types is None
        else tuple(item.lower() for item in content_types),
    )


async def get_link_preview(
    url: str, options: GetLinkPreviewOptions | None = None
) -> LinkPreview:
    options = options or {}
    cache = options.get("cache")
    if (cached := await cache_read(cache, url)) is not None:
        return cached
    response = await fetch_html(url, options)
    result = parse_html(response["body"], response["finalUrl"])
    await cache_write(cache, url, result, options.get("cacheTtlMs", 600_000))
    return result
