"""RSS 2.0, Atom 1.0, and JSON Feed serializers and HTTP response handling."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from inspect import isawaitable
from math import floor, isfinite
from time import monotonic
from typing import Any, Literal, NotRequired, TypedDict

from molecule_api.bonds.xml_sitemap import escape_xml as _xml_escape
from molecule_api.bonds.xml_sitemap import to_iso_date as _datetime_iso
from molecule_api.bonds.xml_sitemap import to_rfc822 as _rfc822
from molecule_api.feed_parser import to_iso_date
from molecule_api.sitemap import FeedDate

type FeedOutputFormat = Literal["rss-2.0", "atom-1.0", "json-feed"]

_ATOM = "http://www.w3.org/2005/Atom"
_DUBLIN = "http://purl.org/dc/elements/1.1/"
_CONTENT = "http://purl.org/rss/1.0/modules/content/"
_ITUNES = "http://www.itunes.com/dtds/podcast-1.0.dtd"
_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
_DEFAULT_MIME = "application/octet-stream"
_ILLEGAL = dict.fromkeys(code for code in range(32) if code not in {9, 10, 13})
_SCHEME = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.-]*):")
_WEB_SCHEMES = {"http", "https", "mailto", "ftp", "tel"}
FEED_CONTENT_TYPES: dict[FeedOutputFormat, str] = {
    "rss-2.0": "application/rss+xml; charset=utf-8",
    "atom-1.0": "application/atom+xml; charset=utf-8",
    "json-feed": "application/feed+json; charset=utf-8",
}


class FeedAuthor(TypedDict):
    name: str
    email: NotRequired[str]
    url: NotRequired[str]
    avatarUrl: NotRequired[str]


class FeedItemEnclosure(TypedDict):
    url: str
    type: NotRequired[str]
    length: NotRequired[float]
    title: NotRequired[str]
    durationSeconds: NotRequired[float]


class FeedItemItunes(TypedDict, total=False):
    durationSeconds: float
    imageUrl: str
    author: str
    explicit: bool
    episode: float
    season: float
    summary: str


class FeedChannelItunes(TypedDict, total=False):
    author: str
    owner: FeedAuthor
    imageUrl: str
    explicit: bool
    categories: list[str]
    summary: str
    type: Literal["episodic", "serial"]


class FeedItem(TypedDict):
    id: str
    title: str
    link: NotRequired[str]
    summary: NotRequired[str]
    content: NotRequired[str]
    contentIsHtml: NotRequired[bool]
    authors: NotRequired[list[FeedAuthor]]
    publishedAt: NotRequired[FeedDate]
    updatedAt: NotRequired[FeedDate]
    categories: NotRequired[list[str]]
    enclosures: NotRequired[list[FeedItemEnclosure]]
    itunes: NotRequired[FeedItemItunes]


class Feed(TypedDict):
    title: str
    link: str
    description: str
    items: list[FeedItem]
    feedUrl: NotRequired[str]
    language: NotRequired[str]
    updatedAt: NotRequired[FeedDate]
    authors: NotRequired[list[FeedAuthor]]
    copyright: NotRequired[str]
    imageUrl: NotRequired[str]
    categories: NotRequired[list[str]]
    itunes: NotRequired[FeedChannelItunes]


class FeedSerializeError(ValueError):
    def __init__(self, message: str, format_: FeedOutputFormat | None = None) -> None:
        super().__init__(message)
        self.format = format_


def escape_xml(value: str | float | bool | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return _xml_escape(str(value).translate(_ILLEGAL))


escape_attr = escape_xml


def escape_url(value: str | None) -> str:
    url = (value or "").strip().translate(_ILLEGAL)
    scheme = _SCHEME.match(url)
    if scheme and scheme[1].lower() not in _WEB_SCHEMES:
        return "about:blank"
    return escape_xml(url)


def wrap_cdata(value: str | None) -> str:
    sanitized = (value or "").translate(_ILLEGAL).replace("]]>", "]]]]><![CDATA[>")
    return f"<![CDATA[{sanitized}]]>"


def _attr(attributes: Mapping[str, str | float | bool] | None) -> str:
    return "".join(
        f' {key}="{escape_xml(value)}"' for key, value in (attributes or {}).items()
    )


def _tag(
    tag: str,
    value: str | float | bool | None,
    *,
    attributes: Mapping[str, str | float | bool] | None = None,
    escaped: bool = False,
) -> str:
    body = value if escaped else escape_xml(value)
    return f"<{tag}{_attr(attributes)}>{body}</{tag}>"


def _empty(tag: str, **attributes: str | float | bool) -> str:
    return f"<{tag}{_attr(attributes)}/>"


def _group(
    tag: str,
    parts: Sequence[str],
    pretty: bool,
    attributes: Mapping[str, str] | None = None,
) -> str:
    opening = f"<{tag}{_attr(attributes)}>"
    if not pretty:
        return opening + "".join(parts) + f"</{tag}>"
    padded = indent("\n".join(parts), 2)
    return f"{opening}\n{padded}\n</{tag}>"


def indent(body: str, pad: int) -> str:
    prefix = " " * pad
    return "\n".join(prefix + line if line else line for line in body.split("\n"))


def looks_like_http_url(value: str | None) -> bool:
    return bool(value and re.match(r"^https?://", value.strip(), re.IGNORECASE))


def to_iso(value: FeedDate | None) -> str | None:
    if isinstance(value, str):
        return to_iso_date(value.strip())
    if isinstance(value, date):
        return to_iso_date(_datetime_iso(value))
    return None


def to_rfc822(value: FeedDate | None) -> str | None:
    return _rfc822(moment) if (moment := to_iso(value)) else None


def _finite(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and isfinite(value)
    )


def to_hh_mm_ss(seconds: float | None) -> str | None:
    if seconds is None or not _finite(seconds) or seconds < 0:
        return None
    hours, rest = divmod(floor(seconds), 3600)
    minutes, seconds = divmod(rest, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def assert_feed_shape(feed: Feed, format_: FeedOutputFormat) -> None:
    if not isinstance(feed, Mapping):
        raise FeedSerializeError("feed must be an object", format_)
    for required in (
        ("title", "link", "description") if format_ == "rss-2.0" else ("title", "link")
    ):
        value = feed.get(required)
        if not isinstance(value, str) or not value:
            raise FeedSerializeError(f"feed.{required} is required", format_)
    if not isinstance(feed.get("items"), list):
        raise FeedSerializeError("feed.items must be an array", format_)
    for index, item in enumerate(feed["items"]):
        if not isinstance(item, Mapping):
            raise FeedSerializeError(f"feed.items[{index}] must be an object", format_)
        if not isinstance(item.get("id"), str) or not item["id"]:
            raise FeedSerializeError(f"feed.items[{index}].id is required", format_)
        if not isinstance(item.get("title"), str):
            raise FeedSerializeError(
                f"feed.items[{index}].title must be a string", format_
            )


def _rss_author(author: FeedAuthor) -> str | None:
    email, name = author.get("email"), author.get("name")
    return f"{email} ({name})" if email and name else email


def _rss_item(item: FeedItem, podcast: bool, pretty: bool) -> str:
    lines = [_tag("title", item["title"])]
    if item.get("link"):
        lines.append(_tag("link", escape_url(item["link"]), escaped=True))
    permalink = looks_like_http_url(item["id"])
    lines.append(_tag("guid", item["id"], attributes={"isPermaLink": permalink}))
    if pub_date := to_rfc822(item.get("publishedAt")):
        lines.append(_tag("pubDate", pub_date))
    if authors := item.get("authors"):
        if author := _rss_author(authors[0]):
            lines.append(_tag("author", author))
        elif authors[0].get("name"):
            lines.append(_tag("dc:creator", authors[0]["name"]))
    lines.extend(_tag("category", category) for category in item.get("categories", []))
    if "summary" in item:
        lines.append(_tag("description", wrap_cdata(item["summary"]), escaped=True))
    if "content" in item:
        lines.append(_tag("content:encoded", wrap_cdata(item["content"]), escaped=True))
    for media in item.get("enclosures", []):
        length = media["length"] if _finite(media.get("length")) else 0
        lines.append(
            _empty(
                "enclosure",
                url=media["url"],
                length=length,
                type=media.get("type", _DEFAULT_MIME),
            )
        )
    details = item.get("itunes")
    if podcast and details is not None:
        if details.get("author"):
            lines.append(_tag("itunes:author", details["author"]))
        if duration := to_hh_mm_ss(details.get("durationSeconds")):
            lines.append(_tag("itunes:duration", duration))
        if "explicit" in details:
            lines.append(_tag("itunes:explicit", details["explicit"]))
        if details.get("imageUrl"):
            lines.append(_empty("itunes:image", href=details["imageUrl"]))
        for tag, number in (
            ("itunes:episode", details.get("episode")),
            ("itunes:season", details.get("season")),
        ):
            if _finite(number):
                lines.append(_tag(tag, number))
        if details.get("summary"):
            lines.append(
                _tag("itunes:summary", wrap_cdata(details["summary"]), escaped=True)
            )
    return _group("item", lines, pretty)


def _rss_itunes(details: FeedChannelItunes, pretty: bool) -> list[str]:
    lines = []
    if details.get("author"):
        lines.append(_tag("itunes:author", details["author"]))
    if details.get("summary"):
        lines.append(
            _tag("itunes:summary", wrap_cdata(details["summary"]), escaped=True)
        )
    if "explicit" in details:
        lines.append(_tag("itunes:explicit", details["explicit"]))
    if details.get("imageUrl"):
        lines.append(_empty("itunes:image", href=details["imageUrl"]))
    if details.get("type"):
        lines.append(_tag("itunes:type", details["type"]))
    if owner := details.get("owner"):
        lines.append(
            _group(
                "itunes:owner",
                [
                    _tag("itunes:name", owner.get("name")),
                    _tag("itunes:email", owner.get("email")),
                ],
                pretty,
            )
        )
    lines.extend(
        _empty("itunes:category", text=category)
        for category in details.get("categories", [])
    )
    return lines


def serialize_rss2(
    feed: Feed, *, pretty: bool = True, xml_declaration: str = _DECLARATION
) -> str:
    assert_feed_shape(feed, "rss-2.0")
    title, link = feed["title"], escape_url(feed["link"])
    lines = [
        _tag("title", title),
        _tag("link", link, escaped=True),
        _tag("description", feed["description"]),
    ]
    if feed.get("language"):
        lines.append(_tag("language", feed["language"]))
    if feed.get("copyright"):
        lines.append(_tag("copyright", feed["copyright"]))
    if (authors := feed.get("authors")) and (email := _rss_author(authors[0])):
        lines.append(_tag("managingEditor", email))
    if last_build := to_rfc822(feed.get("updatedAt")):
        lines.append(_tag("lastBuildDate", last_build))
    if feed.get("feedUrl"):
        lines.append(
            _empty(
                "atom:link",
                href=feed["feedUrl"],
                rel="self",
                type="application/rss+xml",
            )
        )
    if feed.get("imageUrl"):
        lines.append(
            _group(
                "image",
                [
                    _tag("url", escape_url(feed["imageUrl"]), escaped=True),
                    _tag("title", title),
                    _tag("link", link, escaped=True),
                ],
                pretty,
            )
        )
    lines.extend(_tag("category", category) for category in feed.get("categories", []))
    podcast = "itunes" in feed
    ns = {
        "version": "2.0",
        "xmlns:dc": _DUBLIN,
        "xmlns:content": _CONTENT,
        "xmlns:atom": _ATOM,
    }
    if podcast:
        ns["xmlns:itunes"] = _ITUNES
        lines.extend(_rss_itunes(feed["itunes"], pretty))
    lines.extend(_rss_item(item, podcast, pretty) for item in feed["items"])
    return (
        xml_declaration
        + ("\n" if pretty else "")
        + _group("rss", [_group("channel", lines, pretty)], pretty, ns)
    )


def _atom_author(author: FeedAuthor, pretty: bool) -> str:
    lines = [_tag("name", author.get("name") or "Anonymous")]
    if author.get("email"):
        lines.append(_tag("email", author["email"]))
    if author.get("url"):
        lines.append(_tag("uri", escape_url(author["url"]), escaped=True))
    return _group("author", lines, pretty)


def _atom_item(item: FeedItem, updated: str, pretty: bool) -> str:
    lines = [_tag("id", item["id"]), _tag("title", item["title"])]
    if item.get("link"):
        lines.append(_empty("link", rel="alternate", href=item["link"]))
    published = to_iso(item.get("publishedAt"))
    lines.append(_tag("updated", to_iso(item.get("updatedAt")) or published or updated))
    if published:
        lines.append(_tag("published", published))
    lines.extend(_atom_author(person, pretty) for person in item.get("authors", []))
    lines.extend(
        _empty("category", term=category) for category in item.get("categories", [])
    )
    if "summary" in item:
        lines.append(
            _tag(
                "summary",
                wrap_cdata(item["summary"]),
                attributes={"type": "html"},
                escaped=True,
            )
        )
    if "content" in item:
        html = item.get("contentIsHtml", True)
        lines.append(
            _tag(
                "content",
                wrap_cdata(item["content"]) if html else item["content"],
                attributes={"type": "html" if html else "text"},
                escaped=html,
            )
        )
    for media in item.get("enclosures", []):
        attrs: dict[str, str | float] = {
            "rel": "enclosure",
            "href": media["url"],
            "type": media.get("type", _DEFAULT_MIME),
        }
        if _finite(media.get("length")):
            attrs["length"] = media["length"]
        if media.get("title"):
            attrs["title"] = media["title"]
        lines.append(_empty("link", **attrs))
    return _group("entry", lines, pretty)


def serialize_atom1(
    feed: Feed, *, pretty: bool = True, xml_declaration: str = _DECLARATION
) -> str:
    assert_feed_shape(feed, "atom-1.0")
    updated = to_iso(feed.get("updatedAt")) or _datetime_iso(datetime.now(UTC))
    lines = [
        _tag("id", feed.get("feedUrl", feed["link"])),
        _tag("title", feed["title"]),
    ]
    if feed.get("description"):
        lines.append(_tag("subtitle", feed["description"]))
    lines.extend(
        [_tag("updated", updated), _empty("link", rel="alternate", href=feed["link"])]
    )
    if feed.get("feedUrl"):
        lines.append(
            _empty(
                "link", rel="self", href=feed["feedUrl"], type="application/atom+xml"
            )
        )
    if feed.get("imageUrl"):
        image = escape_url(feed["imageUrl"])
        lines.extend(
            [_tag("logo", image, escaped=True), _tag("icon", image, escaped=True)]
        )
    if feed.get("copyright"):
        lines.append(_tag("rights", feed["copyright"]))
    lines.extend(_atom_author(person, pretty) for person in feed.get("authors", []))
    lines.extend(_atom_item(item, updated, pretty) for item in feed["items"])
    attrs = {"xmlns": _ATOM}
    if feed.get("language"):
        attrs["xml:lang"] = feed["language"]
    return (
        xml_declaration
        + ("\n" if pretty else "")
        + _group("feed", lines, pretty, attrs)
    )


def _json_author(author: FeedAuthor) -> dict[str, str]:
    pairs = (
        ("name", author.get("name")),
        ("url", author.get("url")),
        ("avatar", author.get("avatarUrl")),
    )
    return {key: value for key, value in pairs if value}


def _json_item(item: FeedItem) -> dict[str, Any]:
    result: dict[str, Any] = {"id": item["id"], "title": item["title"]}
    if item.get("link"):
        result.update(url=item["link"], external_url=item["link"])
    if "summary" in item:
        result["summary"] = item["summary"]
    if "content" in item:
        result[
            "content_html" if item.get("contentIsHtml", True) else "content_text"
        ] = item["content"]
    if published := to_iso(item.get("publishedAt")):
        result["date_published"] = published
    if modified := to_iso(item.get("updatedAt")):
        result["date_modified"] = modified
    if authors := item.get("authors"):
        result["authors"] = [_json_author(author) for author in authors]
    if categories := item.get("categories"):
        result["tags"] = list(categories)
    if enclosures := item.get("enclosures"):
        attachments = []
        for enc in enclosures:
            asset: dict[str, Any] = {
                "url": enc["url"],
                "mime_type": enc.get("type", _DEFAULT_MIME),
            }
            if _finite(enc.get("length")):
                asset["size_in_bytes"] = enc["length"]
            if _finite(enc.get("durationSeconds")):
                asset["duration_in_seconds"] = enc["durationSeconds"]
            if enc.get("title"):
                asset["title"] = enc["title"]
            attachments.append(asset)
        result["attachments"] = attachments
    return result


def serialize_json_feed(feed: Feed, *, pretty: bool = False) -> str:
    assert_feed_shape(feed, "json-feed")
    output: dict[str, Any] = {
        "version": "https://jsonfeed.org/version/1.1",
        "title": feed["title"],
        "home_page_url": feed["link"],
    }
    if feed.get("feedUrl"):
        output["feed_url"] = feed["feedUrl"]
    if feed.get("description"):
        output["description"] = feed["description"]
    if feed.get("language"):
        output["language"] = feed["language"]
    if image := feed.get("imageUrl"):
        output.update(icon=image, favicon=image)
    if authors := feed.get("authors"):
        output["authors"] = [_json_author(author) for author in authors]
    output["items"] = [_json_item(item) for item in feed["items"]]
    return json.dumps(
        output,
        ensure_ascii=False,
        indent=2 if pretty else None,
        separators=None if pretty else (",", ":"),
    )


def serialize_feed(feed: Feed, format_: FeedOutputFormat) -> str:
    if format_ == "rss-2.0":
        return serialize_rss2(feed)
    if format_ == "atom-1.0":
        return serialize_atom1(feed)
    return serialize_json_feed(feed)


class FeedRequest(TypedDict):
    extension: str
    ifNoneMatch: NotRequired[str]


class FeedResponse(TypedDict):
    status: int
    headers: dict[str, str]
    body: str


@dataclass(frozen=True)
class _FeedCache:
    body: str
    etag: str
    generated_at: float


def _etag(body: str) -> str:
    raw = body.encode("utf-16-le", "surrogatepass")
    value = 5381
    for offset in range(0, len(raw), 2):
        value = ((value * 33) ^ (raw[offset] | raw[offset + 1] << 8)) & 0xFFFFFFFF
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    encoded = ""
    while value:
        value, digit = divmod(value, 36)
        encoded = digits[digit] + encoded
    return f'"{encoded or "0"}"'


def create_feed_handler(
    load_feed: Callable[[], Feed | Awaitable[Feed]],
    *,
    cache_ttl_ms: float = 60_000,
    extensions: Mapping[str, FeedOutputFormat] | None = None,
    on_error: Callable[[Exception], object] | None = None,
) -> Callable[[FeedRequest], Awaitable[FeedResponse]]:
    formats: dict[str, FeedOutputFormat] = {
        "rss": "rss-2.0",
        "atom": "atom-1.0",
        "json": "json-feed",
        **(extensions or {}),
    }
    cache: dict[FeedOutputFormat, _FeedCache] = {}
    locks = {key: asyncio.Lock() for key in FEED_CONTENT_TYPES}

    async def handle(request: FeedRequest) -> FeedResponse:
        format_ = formats.get(request.get("extension", "").lower())
        if format_ is None:
            return {"status": 404, "headers": {}, "body": ""}
        async with locks[format_]:
            entry = cache.get(format_)
            now = monotonic() * 1000
            if entry is None or now - entry.generated_at > cache_ttl_ms:
                try:
                    loaded = load_feed()
                    body = serialize_feed(
                        await loaded if isawaitable(loaded) else loaded, format_
                    )
                    entry = _FeedCache(body, _etag(body), now)
                    if cache_ttl_ms > 0:
                        cache[format_] = entry
                except Exception as error:  # noqa: BLE001 - app loaders may raise any exception.
                    if on_error is not None:
                        on_error(error)
                    return {"status": 503, "headers": {}, "body": ""}
        if request.get("ifNoneMatch") == entry.etag:
            return {"status": 304, "headers": {"ETag": entry.etag}, "body": ""}
        return {
            "status": 200,
            "body": entry.body,
            "headers": {
                "Content-Type": FEED_CONTENT_TYPES[format_],
                "ETag": entry.etag,
                "Cache-Control": f"public, max-age={floor(cache_ttl_ms / 1000)}"
                if cache_ttl_ms > 0
                else "no-store",
            },
        }

    return handle
