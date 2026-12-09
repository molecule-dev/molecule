"""Normalize RSS 2.0, Atom, RSS 1.0/RDF, and JSON feeds."""

import json
import re
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from hashlib import sha1
from math import isfinite
from typing import Any, Literal, NotRequired, TypedDict, cast
from xml.etree.ElementTree import (
    Element,
    ParseError,
    TreeBuilder,
    XMLParser,
    fromstring,
)

type FeedFormat = Literal["rss-2.0", "atom-1.0", "rdf-1.0", "json-feed"]

_ATOM = "{http://www.w3.org/2005/Atom}"
_RDF = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}"
_RSS = "{http://purl.org/rss/1.0/}"
_DC = "{http://purl.org/dc/elements/1.1/}"
_CONTENT = "{http://purl.org/rss/1.0/modules/content/}"
_ITUNES = "{http://www.itunes.com/dtds/podcast-1.0.dtd}"
_XHTML = "{http://www.w3.org/1999/xhtml}"
_XML = "{http://www.w3.org/XML/1998/namespace}"
_HTML_BLOCK = re.compile(
    r"<(script|style)\b[^>]*>.*?</\1\s*>", re.IGNORECASE | re.DOTALL
)
_HTML_TAG = re.compile(r"</?(?:script|style)\b[^>]*>", re.IGNORECASE)
_EVENT = re.compile(r"\son[a-z]+\s*=\s*(\"[^\"]*\"|'[^']*'|[^\s>]+)", re.IGNORECASE)
_URL = re.compile(
    r"(\s(?:href|src|xlink:href|action|formaction))\s*=\s*(['\"])\s*javascript:[^'\"]*\2",
    re.IGNORECASE,
)


class FeedEnclosure(TypedDict):
    url: str
    type: NotRequired[str]
    length: NotRequired[float]
    title: NotRequired[str]
    durationSeconds: NotRequired[float]


class NormalizedFeed(TypedDict):
    title: str
    format: FeedFormat
    description: NotRequired[str]
    link: NotRequired[str]
    feedUrl: NotRequired[str]
    language: NotRequired[str]
    updatedAt: NotRequired[str]
    author: NotRequired[str]
    copyright: NotRequired[str]
    imageUrl: NotRequired[str]


class NormalizedFeedItem(TypedDict):
    id: str
    title: str
    link: NotRequired[str]
    summary: NotRequired[str]
    content: NotRequired[str]
    author: NotRequired[str]
    publishedAt: NotRequired[str]
    updatedAt: NotRequired[str]
    categories: NotRequired[list[str]]
    enclosures: NotRequired[list[FeedEnclosure]]


class ParsedFeed(TypedDict):
    feed: NormalizedFeed
    items: list[NormalizedFeedItem]


class ParseFeedOptions(TypedDict, total=False):
    contentType: str
    format: FeedFormat
    sanitizeHtml: bool


class FeedParseError(ValueError):
    def __init__(self, message: str, format_: FeedFormat | None = None) -> None:
        super().__init__(message)
        self.format = format_


class _FeedDtdError(ValueError):
    pass


class _FeedTreeBuilder(TreeBuilder):
    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        raise _FeedDtdError("Feed XML cannot declare a DTD")


def detect_feed_format(body: str, content_type: str | None = None) -> FeedFormat | None:
    trimmed = body.lstrip()
    if "json" in (content_type or "").lower() or trimmed.startswith(("{", "[")):
        return "json-feed"
    for pattern, kind in (
        (r"<rss\b", "rss-2.0"),
        (r"<feed\b", "atom-1.0"),
        (r"<(?:rdf:)?RDF\b", "rdf-1.0"),
    ):
        if re.search(pattern, trimmed[:2048], re.IGNORECASE):
            return cast(FeedFormat, kind)
    return None


def sanitize_html(html: str | None) -> str | None:
    if html is None:
        return None
    return _URL.sub(
        r"\1=\2#\2", _EVENT.sub("", _HTML_TAG.sub("", _HTML_BLOCK.sub("", html)))
    )


def to_iso_date(value: str | None) -> str | None:
    if not value:
        return None
    try:
        date = datetime.fromisoformat(value)
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
        except (ValueError, OverflowError):
            return None
    try:
        if date.tzinfo is None:
            date = date.replace(tzinfo=UTC)
        return (
            date.astimezone(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, OverflowError):
        return None


def _number(value: object, *, allow_string: bool = False) -> float | None:
    if not isinstance(value, (int, float, str)) or isinstance(value, bool):
        return None
    if isinstance(value, str) and not allow_string:
        return None
    try:
        result = float(value)
    except (ValueError, OverflowError):
        return None
    return result if isfinite(result) and result >= 0 else None


def parse_itunes_duration(value: str | None) -> float | None:
    if not value or not (text := value.strip()):
        return None
    if re.fullmatch(r"[0-9]+", text):
        return _number(text, allow_string=True)
    pieces = text.split(":")
    if len(pieces) not in {2, 3}:
        return None
    try:
        values = [float(part.strip() or 0) for part in pieces]
    except ValueError:
        return None
    if any(not isfinite(value) for value in values):
        return None
    return sum(value * 60**position for position, value in enumerate(reversed(values)))


def synthesize_item_id(title: str, published_at: str | None = None) -> str:
    value = title + "\x01" + (published_at or "")
    utf8 = (
        value.encode("utf-16-le", "surrogatepass")
        .decode("utf-16-le", "replace")
        .encode()
    )
    return sha1(utf8, usedforsecurity=False).hexdigest()


def _trim(value: object) -> str | None:
    return (value.strip() or None) if isinstance(value, str) else None


def _text(node: Element | None, *tags: str) -> str | None:
    if node is None:
        return None
    if not tags:
        return _trim((node.text or "") + "".join(child.tail or "" for child in node))
    for tag in tags:
        for child in node.findall(tag):
            if value := _text(child):
                return value
    return None


def _attr(node: Element | None, key: str) -> str | None:
    return _trim(node.get(key)) if node is not None else None


def _feed(
    format_: FeedFormat, title: str | None, **fields: str | None
) -> NormalizedFeed:
    return cast(
        NormalizedFeed,
        {
            "title": title or "",
            "format": format_,
            **{key: value for key, value in fields.items() if value is not None},
        },
    )


def _item(
    title: str | None,
    guid: str | None,
    link: str | None,
    published: str | None,
    sanitize: bool,
    **fields: Any,
) -> NormalizedFeedItem:
    item_title = title or ""
    if sanitize:
        for key in ("summary", "content"):
            if key in fields:
                fields[key] = sanitize_html(fields[key])
    values = {"link": link, "publishedAt": published, **fields}
    return cast(
        NormalizedFeedItem,
        {
            "id": guid or link or synthesize_item_id(item_title, published),
            "title": item_title,
            **{key: value for key, value in values.items() if value},
        },
    )


def _enclosure(url: str, **fields: Any) -> FeedEnclosure:
    return cast(
        FeedEnclosure,
        {
            "url": url,
            **{key: value for key, value in fields.items() if value is not None},
        },
    )


def _rss(root: Element, sanitize: bool) -> ParsedFeed:
    channel = root.find("channel")
    if channel is None:
        raise FeedParseError("RSS feed is missing a channel", "rss-2.0")
    feed = _feed(
        "rss-2.0",
        _text(channel, "title"),
        description=_text(channel, "description"),
        link=_text(channel, "link"),
        feedUrl=_attr(channel.find(_ATOM + "link"), "href"),
        language=_text(channel, "language"),
        copyright=_text(channel, "copyright"),
        updatedAt=to_iso_date(_text(channel, "lastBuildDate"))
        or to_iso_date(_text(channel, "pubDate")),
        author=_text(channel, "managingEditor", _ITUNES + "author"),
        imageUrl=_text(channel.find("image"), "url")
        or _attr(channel.find(_ITUNES + "image"), "href"),
    )
    items = []
    for node in channel.findall("item"):
        categories = [
            value for child in node.findall("category") if (value := _text(child))
        ]
        categories += [
            value
            for child in node.findall(_ITUNES + "category")
            if (value := _attr(child, "text"))
        ]
        duration = parse_itunes_duration(_text(node, _ITUNES + "duration"))
        enclosures = [
            _enclosure(
                url,
                type=_attr(child, "type"),
                length=_number(_attr(child, "length"), allow_string=True),
                durationSeconds=duration,
            )
            for child in node.findall("enclosure")
            if (url := _attr(child, "url"))
        ]
        items.append(
            _item(
                _text(node, "title"),
                _text(node, "guid"),
                _text(node, "link"),
                to_iso_date(_text(node, "pubDate")),
                sanitize,
                updatedAt=to_iso_date(
                    _text(node, _ATOM + "updated", _DC + "date", "updated")
                ),
                summary=_text(node, "description"),
                content=_text(node, _CONTENT + "encoded", "content", _XHTML + "body"),
                author=_text(node, "author", _DC + "creator", _ITUNES + "author"),
                categories=categories,
                enclosures=enclosures,
            )
        )
    return {"feed": feed, "items": items}


def _rdf(root: Element, sanitize: bool) -> ParsedFeed:
    namespace = _RSS if root.find(_RSS + "channel") is not None else ""
    channel = root.find(namespace + "channel")
    feed = _feed(
        "rdf-1.0",
        _text(channel, namespace + "title"),
        description=_text(channel, namespace + "description"),
        link=_text(channel, namespace + "link"),
        language=_text(channel, _DC + "language", namespace + "language"),
        updatedAt=to_iso_date(
            _text(channel, _DC + "date", namespace + "lastBuildDate")
        ),
        author=_text(channel, _DC + "creator", namespace + "managingEditor"),
        copyright=_text(channel, _DC + "rights", namespace + "copyright"),
    )
    items = []
    for node in root.findall(namespace + "item"):
        categories = [
            value
            for key in (_DC + "subject", namespace + "category")
            for child in node.findall(key)
            if (value := _text(child))
        ]
        items.append(
            _item(
                _text(node, namespace + "title"),
                None,
                _text(node, namespace + "link"),
                to_iso_date(_text(node, _DC + "date", namespace + "pubDate")),
                sanitize,
                summary=_text(node, namespace + "description"),
                content=_text(node, _CONTENT + "encoded"),
                author=_text(node, _DC + "creator"),
                categories=categories,
            )
        )
    return {"feed": feed, "items": items}


def _atom_link(links: list[Element], relation: str) -> str | None:
    for link in links:
        if (link.get("rel") or "alternate") == relation:
            value = _attr(link, "href")
            if relation == "alternate":
                value = value or _text(link)
            if value:
                return value
    return None


def _atom_author(node: Element, prefix: str) -> str | None:
    author = node.find(prefix + "author")
    return _text(author, prefix + "name", prefix + "email") or _text(author)


def _atom(root: Element, sanitize: bool) -> ParsedFeed:
    ns = _ATOM if root.tag == _ATOM + "feed" else ""
    links = root.findall(ns + "link")
    feed = _feed(
        "atom-1.0",
        _text(root, ns + "title"),
        description=_text(root, ns + "subtitle", ns + "summary"),
        link=_atom_link(links, "alternate"),
        feedUrl=_atom_link(links, "self"),
        language=_attr(root, _XML + "lang") or _text(root, ns + "language"),
        updatedAt=to_iso_date(_text(root, ns + "updated")),
        author=_atom_author(root, ns),
        copyright=_text(root, ns + "rights"),
        imageUrl=_text(root, ns + "logo", ns + "icon"),
    )
    items = []
    for entry in root.findall(ns + "entry"):
        links = entry.findall(ns + "link")
        categories = [
            value
            for child in entry.findall(ns + "category")
            if (value := _attr(child, "term") or _attr(child, "label") or _text(child))
        ]
        enclosures = [
            _enclosure(
                url,
                type=_attr(link, "type"),
                length=_number(_attr(link, "length"), allow_string=True),
                title=_attr(link, "title"),
            )
            for link in links
            if link.get("rel") == "enclosure" and (url := _attr(link, "href"))
        ]
        items.append(
            _item(
                _text(entry, ns + "title"),
                _text(entry, ns + "id"),
                _atom_link(links, "alternate"),
                to_iso_date(_text(entry, ns + "published", ns + "issued")),
                sanitize,
                updatedAt=to_iso_date(_text(entry, ns + "updated", ns + "modified")),
                summary=_text(entry, ns + "summary"),
                content=_text(entry, ns + "content"),
                author=_atom_author(entry, ns),
                categories=categories,
                enclosures=enclosures,
            )
        )
    return {"feed": feed, "items": items}


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _json_author(obj: dict[str, Any]) -> str | None:
    author = obj.get("author")
    if author is None:
        author = obj.get("authors")
    while isinstance(author, list):
        author = author[0] if author else None
    if isinstance(author, dict):
        return _trim(author.get("name")) or _trim(author.get("url"))
    return _trim(author)


def _json_feed(body: str, sanitize: bool) -> ParsedFeed:
    try:
        data = json.loads(body)
    except (ValueError, RecursionError):
        raise FeedParseError("Invalid JSON Feed body", "json-feed") from None
    if isinstance(data, list):
        data = {}
    if not isinstance(data, dict):
        raise FeedParseError("JSON Feed body is not an object", "json-feed")
    title = data.get("title")
    feed = _feed(
        "json-feed",
        title if isinstance(title, str) else "",
        description=_trim(data.get("description")),
        link=_trim(data.get("home_page_url")),
        feedUrl=_trim(data.get("feed_url")),
        language=_trim(data.get("language")),
        author=_json_author(data),
        imageUrl=_trim(data.get("icon")) or _trim(data.get("favicon")),
    )
    items = []
    for item in _list(data.get("items")):
        if not isinstance(item, (dict, list)):
            continue
        raw = item if isinstance(item, dict) else {}
        enclosures = [
            _enclosure(
                url,
                type=_trim(attachment.get("mime_type")),
                title=_trim(attachment.get("title")),
                length=_number(attachment.get("size_in_bytes")),
                durationSeconds=_number(attachment.get("duration_in_seconds")),
            )
            for attachment in _list(raw.get("attachments"))
            if isinstance(attachment, dict) and (url := _trim(attachment.get("url")))
        ]
        items.append(
            _item(
                _trim(raw.get("title")),
                _trim(raw.get("id")),
                _trim(raw.get("url")) or _trim(raw.get("external_url")),
                to_iso_date(_trim(raw.get("date_published"))),
                sanitize,
                updatedAt=to_iso_date(_trim(raw.get("date_modified"))),
                summary=_trim(raw.get("summary")),
                content=_trim(raw.get("content_html"))
                or _trim(raw.get("content_text")),
                author=_json_author(raw),
                categories=[
                    tag
                    for tag in _list(raw.get("tags"))
                    if isinstance(tag, str) and tag
                ],
                enclosures=enclosures,
            )
        )
    return {"feed": feed, "items": items}


def parse_feed(body: str, options: ParseFeedOptions | None = None) -> ParsedFeed:
    if not isinstance(body, str) or not body.strip():
        raise FeedParseError("Feed body is empty")
    options = options or {}
    format_ = options.get("format") or detect_feed_format(
        body, options.get("contentType")
    )
    sanitize = options.get("sanitizeHtml", True)
    if format_ == "json-feed":
        return _json_feed(body, sanitize)
    if format_ is None:
        raise FeedParseError("Unable to detect feed format")
    try:
        root = fromstring(body, parser=XMLParser(target=_FeedTreeBuilder()))
    except _FeedDtdError as error:
        raise FeedParseError(str(error), format_) from None
    except (ParseError, ValueError):
        raise FeedParseError("Invalid XML feed body", format_) from None
    if format_ == "rss-2.0" and root.tag == "rss":
        return _rss(root, sanitize)
    if format_ == "rdf-1.0" and root.tag in {_RDF + "RDF", "RDF"}:
        return _rdf(root, sanitize)
    if format_ == "atom-1.0" and root.tag in {_ATOM + "feed", "feed"}:
        return _atom(root, sanitize)
    raise FeedParseError("XML root does not match the requested feed format", format_)
