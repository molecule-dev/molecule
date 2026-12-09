"""Generate XML sitemaps, site indexes, and RSS and Atom feeds."""

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, time
from email.utils import format_datetime, parsedate_to_datetime
from math import isfinite
from xml.sax.saxutils import escape

from molecule_api.sitemap import (
    AtomAuthor,
    AtomEntry,
    AtomFeed,
    FeedDate,
    RSSFeed,
    RSSItem,
    SitemapUrl,
)

_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
_SITEMAP_NS = "http://www.sitemaps.org/schemas/sitemap/0.9"
_XHTML_NS = "http://www.w3.org/1999/xhtml"
_IMAGE_NS = "http://www.google.com/schemas/sitemap-image/1.1"
_ATOM_NS = "http://www.w3.org/2005/Atom"


def escape_xml(value: str) -> str:
    return escape(value, {'"': "&quot;", "'": "&apos;"})


def _attributes(values: Mapping[str, str]) -> str:
    return " ".join(f'{key}="{escape_xml(value)}"' for key, value in values.items())


def xml_element(
    tag: str, content: str | None = None, attributes: Mapping[str, str] | None = None
) -> str:
    if not content:
        return ""
    attrs = " " + _attributes(attributes) if attributes is not None else ""
    return f"<{tag}{attrs}>{escape_xml(content)}</{tag}>"


def xml_self_closing(tag: str, attributes: Mapping[str, str]) -> str:
    return f"<{tag} {_attributes(attributes)}/>"


def _utc(value: datetime) -> datetime:
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def to_iso_date(value: FeedDate) -> str:
    if isinstance(value, datetime):
        return _utc(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return value if isinstance(value, str) else value.isoformat()


def to_rfc822(value: FeedDate) -> str:
    if isinstance(value, str):
        try:
            moment = datetime.fromisoformat(value)
        except ValueError:
            try:
                moment = parsedate_to_datetime(value)
            except (ValueError, OverflowError):
                return "Invalid Date"
    elif isinstance(value, datetime):
        moment = value
    else:
        moment = datetime.combine(value, time.min)
    return format_datetime(_utc(moment), usegmt=True)


def join_lines(lines: Sequence[str], indent: str, level: int) -> str:
    prefix = indent * level
    return "\n".join(prefix + line for line in lines if line)


def _priority(value: float | None) -> str | None:
    if value is None:
        return None
    if not isfinite(value):
        raise ValueError("Sitemap priority must be finite.")
    rounded = int(value)
    return str(rounded) if value == rounded else str(value)


class XmlSitemap:
    """Keep URLs until generation and build feeds from supplied entries."""

    def __init__(self, *, pretty: bool = False, xsl_url: str | None = None) -> None:
        self._indent = "  " if pretty else ""
        self._newline = "\n" if pretty else ""
        self._stylesheet = xsl_url
        self._urls: list[SitemapUrl] = []

    def add_url(self, url: SitemapUrl) -> None:
        self._urls.append(url)

    def _container(self, name: str, children: Sequence[str], level: int) -> str:
        indent, nl = self._indent, self._newline
        return f"{indent * level}<{name}>{nl}{join_lines(children, indent, level + 1)}{nl}{indent * level}</{name}>"

    def _url(self, entry: SitemapUrl) -> str:
        parts = [
            xml_element("loc", entry["loc"]),
            xml_element("lastmod", to_iso_date(modified))
            if (modified := entry.get("lastmod"))
            else "",
            xml_element("changefreq", entry.get("changefreq")),
            xml_element("priority", _priority(entry.get("priority"))),
        ]
        for alternate in entry.get("alternates", ()):
            parts.append(
                xml_self_closing(
                    "xhtml:link",
                    {
                        "rel": "alternate",
                        "hreflang": alternate["hreflang"],
                        "href": alternate["href"],
                    },
                )
            )
        indent, nl = self._indent, self._newline
        for image in entry.get("images", ()):
            fields = [
                xml_element("image:loc", image["loc"]),
                xml_element("image:caption", image.get("caption")),
                xml_element("image:title", image.get("title")),
            ]
            parts.append(
                f"<image:image>{nl}{join_lines(fields, indent, 4)}{nl}{indent * 3}</image:image>"
            )
        return self._container("url", parts, 1)

    async def generate(self) -> str:
        namespaces = {"xmlns": _SITEMAP_NS}
        if any(url.get("alternates") for url in self._urls):
            namespaces["xmlns:xhtml"] = _XHTML_NS
        if any(url.get("images") for url in self._urls):
            namespaces["xmlns:image"] = _IMAGE_NS
        nl = self._newline
        header = _DECLARATION
        if self._stylesheet:
            header += f'{nl}<?xml-stylesheet type="text/xsl" href="{escape_xml(self._stylesheet)}"?>'
        entries = nl.join(self._url(url) for url in self._urls)
        self._urls.clear()
        return (
            f"{header}{nl}<urlset {_attributes(namespaces)}>{nl}{entries}{nl}</urlset>"
        )

    async def generate_index(self, sitemaps: Sequence[str]) -> str:
        nl = self._newline
        entries = nl.join(
            self._container("sitemap", [xml_element("loc", url)], 1) for url in sitemaps
        )
        return f'{_DECLARATION}{nl}<sitemapindex xmlns="{_SITEMAP_NS}">{nl}{entries}{nl}</sitemapindex>'

    def _rss_item(self, item: RSSItem) -> str:
        fields = [
            xml_element("title", item["title"]),
            xml_element("description", item["description"]),
            xml_element("link", item["link"]),
            xml_element("pubDate", to_rfc822(published))
            if (published := item.get("pubDate"))
            else "",
            xml_element("guid", item.get("guid", item["link"])),
            xml_element("author", item.get("author")),
            *(
                xml_element("category", category)
                for category in item.get("categories", ())
            ),
        ]
        return self._container("item", fields, 2)

    async def rss(self, feed: RSSFeed) -> str:
        indent, nl = self._indent, self._newline
        fields = [
            xml_element("title", feed["title"]),
            xml_element("description", feed["description"]),
            xml_element("link", feed["link"]),
            xml_element("language", feed.get("language")),
        ]
        channel = join_lines(fields, indent, 2)
        items = nl.join(self._rss_item(item) for item in feed["items"])
        if items:
            channel += nl + items
        return f'{_DECLARATION}{nl}<rss version="2.0">{nl}{indent}<channel>{nl}{channel}{nl}{indent}</channel>{nl}</rss>'

    def _author(self, author: AtomAuthor, level: int) -> str:
        fields = [
            xml_element("name", author["name"]),
            xml_element("email", author.get("email")),
            xml_element("uri", author.get("uri")),
        ]
        indent, nl = self._indent, self._newline
        return f"<author>{nl}{join_lines(fields, indent, level + 1)}{nl}{indent * level}</author>"

    def _entry(self, entry: AtomEntry) -> str:
        fields = [
            xml_element("title", entry["title"]),
            xml_self_closing("link", {"href": entry["link"]}),
            xml_element("id", entry.get("id", entry["link"])),
            xml_element("updated", to_iso_date(updated))
            if (updated := entry.get("updated"))
            else "",
            xml_element("summary", entry.get("summary")),
            xml_element("content", entry.get("content"), {"type": "html"}),
        ]
        if author := entry.get("author"):
            fields.append(self._author(author, 3))
        fields.extend(
            xml_self_closing("category", {"term": category})
            for category in entry.get("categories", ())
        )
        return self._container("entry", fields, 1)

    async def atom(self, feed: AtomFeed) -> str:
        fields = [
            xml_element("title", feed["title"]),
            xml_element("subtitle", feed.get("subtitle")),
            xml_self_closing("link", {"href": feed["link"]}),
            xml_element("id", feed["id"]),
            xml_element("updated", to_iso_date(updated))
            if (updated := feed.get("updated"))
            else "",
        ]
        if author := feed.get("author"):
            fields.append(self._author(author, 1))
        content = join_lines(fields, self._indent, 1)
        nl = self._newline
        entries = nl.join(self._entry(entry) for entry in feed["entries"])
        if entries:
            content += nl + entries
        return f'{_DECLARATION}{nl}<feed xmlns="{_ATOM_NS}">{nl}{content}{nl}</feed>'
