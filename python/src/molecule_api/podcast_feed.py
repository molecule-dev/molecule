"""Podcast RSS with iTunes and Podcast Index metadata."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from inspect import isawaitable
from math import floor
from typing import Literal, NotRequired, TypedDict

from molecule_api.feed_serializers import (
    _ATOM,
    _CONTENT,
    _DECLARATION,
    _ITUNES,
    FEED_CONTENT_TYPES,
    FeedResponse,
    _attr,
    _empty,
    _tag,
    to_hh_mm_ss,
    to_rfc822,
    wrap_cdata,
)
from molecule_api.sitemap import FeedDate

_PODCAST_INDEX = "https://podcastindex.org/namespace/1.0"


class PodcastCategory(TypedDict):
    text: str
    subText: NotRequired[str]


class PodcastOwner(TypedDict):
    name: str
    email: str


class PodcastEnclosure(TypedDict):
    url: str
    length: float
    type: str


class PodcastTranscript(TypedDict):
    url: str
    type: str
    language: NotRequired[str]
    rel: NotRequired[Literal["captions"]]


class PodcastEpisode(TypedDict):
    guid: str
    title: str
    enclosure: PodcastEnclosure
    link: NotRequired[str]
    description: NotRequired[str]
    contentEncoded: NotRequired[str]
    author: NotRequired[str]
    imageUrl: NotRequired[str]
    publishedAt: NotRequired[FeedDate]
    durationSeconds: NotRequired[float]
    episodeNumber: NotRequired[float]
    seasonNumber: NotRequired[float]
    episodeType: NotRequired[Literal["full", "trailer", "bonus"]]
    explicit: NotRequired[bool]
    transcripts: NotRequired[list[PodcastTranscript]]


class Podcast(TypedDict):
    title: str
    link: str
    description: str
    episodes: list[PodcastEpisode]
    language: NotRequired[str]
    copyright: NotRequired[str]
    author: NotRequired[str]
    imageUrl: NotRequired[str]
    categories: NotRequired[list[PodcastCategory]]
    explicit: NotRequired[bool]
    type: NotRequired[Literal["episodic", "serial"]]
    owner: NotRequired[PodcastOwner]
    feedUrl: NotRequired[str]
    lastBuildDate: NotRequired[FeedDate]


def format_itunes_duration(seconds: float) -> str:
    duration = to_hh_mm_ss(seconds)
    if duration is None:
        raise ValueError("Podcast duration must be a non-negative finite number")
    return duration.removeprefix("00:")


def format_rfc822(value: FeedDate) -> str:
    result = to_rfc822(value)
    if result is None:
        raise ValueError("Invalid podcast date")
    return result


def _episode(episode: PodcastEpisode, podcast_index: bool) -> list[str]:
    lines = [
        "<item>",
        _tag("title", episode["title"]),
        _tag("guid", episode["guid"], attributes={"isPermaLink": False}),
    ]
    if episode.get("link"):
        lines.append(_tag("link", episode["link"]))
    if episode.get("publishedAt"):
        lines.append(_tag("pubDate", format_rfc822(episode["publishedAt"])))
    if episode.get("author"):
        lines.append(_tag("itunes:author", episode["author"]))
    if "description" in episode:
        content = wrap_cdata(episode["description"])
        lines.extend(
            [
                _tag("description", content, escaped=True),
                _tag("itunes:summary", content, escaped=True),
            ]
        )
    if "contentEncoded" in episode:
        lines.append(
            _tag("content:encoded", wrap_cdata(episode["contentEncoded"]), escaped=True)
        )
    if episode.get("imageUrl"):
        lines.append(_empty("itunes:image", href=episode["imageUrl"]))
    if "durationSeconds" in episode:
        lines.append(
            _tag("itunes:duration", format_itunes_duration(episode["durationSeconds"]))
        )
    if "episodeNumber" in episode:
        lines.append(_tag("itunes:episode", episode["episodeNumber"]))
    if "seasonNumber" in episode:
        lines.append(_tag("itunes:season", episode["seasonNumber"]))
    lines.append(_tag("itunes:episodeType", episode.get("episodeType", "full")))
    if "explicit" in episode:
        lines.append(_tag("itunes:explicit", episode["explicit"]))
    enclosure = episode["enclosure"]
    lines.append(
        _empty(
            "enclosure",
            url=enclosure["url"],
            length=max(0, floor(enclosure["length"])),
            type=enclosure["type"],
        )
    )
    if podcast_index:
        for transcript in episode.get("transcripts", []):
            attrs = {"url": transcript["url"], "type": transcript["type"]}
            if transcript.get("language"):
                attrs["language"] = transcript["language"]
            if transcript.get("rel"):
                attrs["rel"] = transcript["rel"]
            lines.append(_empty("podcast:transcript", **attrs))
    lines.append("</item>")
    return lines


def serialize_podcast_rss(
    podcast: Podcast,
    *,
    include_podcast_namespace: bool = True,
    build_date: FeedDate | None = None,
) -> str:
    date = format_rfc822(
        build_date or podcast.get("lastBuildDate") or datetime.now(UTC)
    )
    namespaces = {
        "version": "2.0",
        "xmlns:itunes": _ITUNES,
        "xmlns:atom": _ATOM,
        "xmlns:content": _CONTENT,
    }
    if include_podcast_namespace:
        namespaces["xmlns:podcast"] = _PODCAST_INDEX
    title = _tag("title", podcast["title"])
    link = _tag("link", podcast["link"])
    description = wrap_cdata(podcast["description"])
    lines = [
        _DECLARATION,
        f"<rss{_attr(namespaces)}>",
        "<channel>",
        title,
        link,
        _tag("description", description, escaped=True),
        _tag("language", podcast.get("language", "en")),
        _tag("lastBuildDate", date),
        _tag("generator", "@molecule/api-feed-podcast"),
    ]
    if podcast.get("copyright"):
        lines.append(_tag("copyright", podcast["copyright"]))
    if podcast.get("feedUrl"):
        lines.append(
            _empty(
                "atom:link",
                href=podcast["feedUrl"],
                rel="self",
                type="application/rss+xml",
            )
        )
    if podcast.get("author"):
        lines.append(_tag("itunes:author", podcast["author"]))
    lines.append(_tag("itunes:summary", description, escaped=True))
    if image := podcast.get("imageUrl"):
        lines.extend(
            [
                _empty("itunes:image", href=image),
                "<image>",
                _tag("url", image),
                title,
                link,
                "</image>",
            ]
        )
    for category in podcast.get("categories", []):
        if sub := category.get("subText"):
            lines.extend(
                [
                    "<itunes:category" + _attr({"text": category["text"]}) + ">",
                    _empty("itunes:category", text=sub),
                    "</itunes:category>",
                ]
            )
        else:
            lines.append(_empty("itunes:category", text=category["text"]))
    lines.append(_tag("itunes:explicit", podcast.get("explicit", False)))
    if podcast.get("type"):
        lines.append(_tag("itunes:type", podcast["type"]))
    if owner := podcast.get("owner"):
        lines.extend(
            [
                "<itunes:owner>",
                _tag("itunes:name", owner["name"]),
                _tag("itunes:email", owner["email"]),
                "</itunes:owner>",
            ]
        )
    for episode in podcast["episodes"]:
        lines.extend(_episode(episode, include_podcast_namespace))
    return "\n".join([*lines, "</channel>", "</rss>"])


class PodcastFeedParams(TypedDict):
    id: str


class PodcastFeedRequest(TypedDict):
    params: PodcastFeedParams


def create_podcast_feed_handler(
    load: Callable[[str], Podcast | None | Awaitable[Podcast | None]],
    *,
    include_podcast_namespace: bool = True,
    build_date: FeedDate | None = None,
) -> Callable[[PodcastFeedRequest], Awaitable[FeedResponse]]:
    async def handle(request: PodcastFeedRequest) -> FeedResponse:
        pending = load(request["params"]["id"])
        podcast = await pending if isawaitable(pending) else pending
        if podcast is None:
            return {
                "status": 404,
                "headers": {"Content-Type": "text/plain; charset=utf-8"},
                "body": "Podcast not found",
            }
        return {
            "status": 200,
            "headers": {"Content-Type": FEED_CONTENT_TYPES["rss-2.0"]},
            "body": serialize_podcast_rss(
                podcast,
                include_podcast_namespace=include_podcast_namespace,
                build_date=build_date,
            ),
        }

    return handle
