"""Portable sitemap, RSS, and Atom provider contracts."""

from collections.abc import Sequence
from datetime import date, datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "sitemap"
type ChangeFrequency = Literal[
    "always", "hourly", "daily", "weekly", "monthly", "yearly", "never"
]
type FeedDate = str | date | datetime


class SitemapAlternate(TypedDict):
    hreflang: str
    href: str


class SitemapImage(TypedDict):
    loc: str
    caption: NotRequired[str]
    title: NotRequired[str]


class SitemapUrl(TypedDict):
    loc: str
    lastmod: NotRequired[FeedDate]
    changefreq: NotRequired[ChangeFrequency]
    priority: NotRequired[float]
    alternates: NotRequired[Sequence[SitemapAlternate]]
    images: NotRequired[Sequence[SitemapImage]]


class RSSItem(TypedDict):
    title: str
    description: str
    link: str
    pubDate: NotRequired[FeedDate]
    guid: NotRequired[str]
    author: NotRequired[str]
    categories: NotRequired[Sequence[str]]


class RSSFeed(TypedDict):
    title: str
    description: str
    link: str
    language: NotRequired[str]
    items: Sequence[RSSItem]


class AtomAuthor(TypedDict):
    name: str
    email: NotRequired[str]
    uri: NotRequired[str]


class AtomEntry(TypedDict):
    title: str
    link: str
    id: NotRequired[str]
    updated: NotRequired[FeedDate]
    summary: NotRequired[str]
    content: NotRequired[str]
    author: NotRequired[AtomAuthor]
    categories: NotRequired[Sequence[str]]


class AtomFeed(TypedDict):
    title: str
    link: str
    id: str
    subtitle: NotRequired[str]
    updated: NotRequired[FeedDate]
    author: NotRequired[AtomAuthor]
    entries: Sequence[AtomEntry]


@runtime_checkable
class SitemapProvider(Protocol):
    def add_url(self, url: SitemapUrl) -> None: ...
    async def generate(self) -> str: ...
    async def generate_index(self, sitemaps: Sequence[str]) -> str: ...
    async def rss(self, feed: RSSFeed) -> str: ...
    async def atom(self, feed: AtomFeed) -> str: ...


class Sitemaps:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: SitemapProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> SitemapProvider:
        return self.bonds.require(BOND_TYPE, as_type=SitemapProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def add_url(self, url: SitemapUrl) -> None:
        self.get_provider().add_url(url)

    async def generate(self) -> str:
        return await self.get_provider().generate()

    async def generate_index(self, sitemaps: Sequence[str]) -> str:
        return await self.get_provider().generate_index(sitemaps)

    async def rss(self, feed: RSSFeed) -> str:
        return await self.get_provider().rss(feed)

    async def atom(self, feed: AtomFeed) -> str:
        return await self.get_provider().atom(feed)
