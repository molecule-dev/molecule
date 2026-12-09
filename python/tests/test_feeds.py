"""Feed parsing verified with the original monorepo's fixture corpus."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.feed_parser import FeedParseError, parse_feed, synthesize_item_id
from molecule_api.feed_serializers import (
    FeedSerializeError,
    create_feed_handler,
    serialize_atom1,
    serialize_json_feed,
    serialize_rss2,
)
from molecule_api.podcast_feed import (
    create_podcast_feed_handler,
    format_itunes_duration,
    serialize_podcast_rss,
)

_FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "packages/api/utilities/feed-rss-parser/src/__tests__/fixtures"
)


@pytest.mark.parametrize(
    ("filename", "format_"),
    [
        ("blog-rss-2.0.xml", "rss-2.0"),
        ("podcast-itunes.xml", "rss-2.0"),
        ("github-releases-atom.xml", "atom-1.0"),
        ("rdf-1.0.xml", "rdf-1.0"),
        ("jsonfeed-1.1.json", "json-feed"),
    ],
)
def test_original_feed_fixtures(filename, format_):
    result = parse_feed((_FIXTURES / filename).read_text())
    assert result["feed"]["format"] == format_
    assert result["feed"]["title"] and result["feed"]["link"]
    assert result["items"]
    assert all(item["id"] and item["title"] for item in result["items"])
    if filename == "podcast-itunes.xml":
        enclosure = result["items"][0]["enclosures"][0]
        assert enclosure["type"].startswith("audio/")
        assert enclosure["durationSeconds"] > 0


def test_normalized_feed_dates_deduplication_and_script_stripping():
    body = """<rss><channel><title>Fixture</title><item><title>Example</title>
    <pubDate>Wed, 01 Jan 2025 12:00:00 +0200</pubDate>
    <description><![CDATA[<p>Before</p><script>tracking code</script><p>After</p>]]></description>
    <category>sample</category><enclosure url="https://example.test/audio" length="0"/>
    </item></channel></rss>"""
    result = parse_feed(body)["items"][0]
    assert result == {
        "id": synthesize_item_id("Example", "2025-01-01T10:00:00.000Z"),
        "title": "Example",
        "publishedAt": "2025-01-01T10:00:00.000Z",
        "summary": "<p>Before</p><p>After</p>",
        "categories": ["sample"],
        "enclosures": [{"url": "https://example.test/audio", "length": 0}],
    }
    assert (
        "<script>" in parse_feed(body, {"sanitizeHtml": False})["items"][0]["summary"]
    )
    with pytest.raises(FeedParseError) as xml:
        parse_feed("<rss><channel></rss>")
    assert xml.value.format == "rss-2.0"
    with pytest.raises(FeedParseError, match="DTD"):
        parse_feed("<!DOCTYPE rss><rss><channel/></rss>")
    with pytest.raises(FeedParseError) as non_json:
        parse_feed("<rss/>", {"contentType": "application/feed+json"})
    assert non_json.value.format == "json-feed"


def test_published_typescript_feed_parser_oracle():
    root = os.getenv("MOLECULE_TEST_FEED_JS_DIR")
    node = shutil.which("node")
    if not root or not node:
        pytest.skip(
            "The original published feed parser is needed for the differential test"
        )
    fixtures = sorted(_FIXTURES.iterdir())
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import {readFileSync} from 'node:fs';
import {parseFeed} from '@molecule/api-feed-rss-parser';
console.log(JSON.stringify(process.argv.slice(1).map((path) => parseFeed(readFileSync(path, 'utf8')))));
""",
            *(fixture.as_posix() for fixture in fixtures),
        ],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert [parse_feed(fixture.read_text()) for fixture in fixtures] == json.loads(
        result.stdout
    )


_ARTICLE_FEED = {
    "title": "A & B 🎧",
    "link": "https://example.test/posts?x=1&y=2",
    "description": "Updates about ‘sample’ media",
    "feedUrl": "https://example.test/feed.xml",
    "language": "en-GB",
    "updatedAt": "2026-05-01T12:00:00+02:00",
    "authors": [
        {
            "name": "Listener's name",
            "email": "public@example.test",
            "url": "https://example.test/me",
            "avatarUrl": "https://example.test/photo.webp",
        }
    ],
    "copyright": "Shared rights 2026",
    "imageUrl": "https://example.test/logo.png",
    "categories": ["Media"],
    "itunes": {
        "author": "Host",
        "owner": {"name": "Editor", "email": "editor@example.test"},
        "categories": ["News"],
        "explicit": False,
    },
    "items": [
        {
            "id": "urn:media:123",
            "title": "Episode & notes",
            "link": "/episode/123",
            "summary": "<p>Summary ]]> fine</p>",
            "publishedAt": "Fri, 01 May 2026 09:30:00 GMT",
            "updatedAt": "2026-05-02T00:00:00Z",
            "content": "<p>Examples</p>\n<p>Second</p>",
            "authors": [{"name": "Author"}],
            "categories": ["One", "Two"],
            "enclosures": [
                {
                    "url": "https://cdn.example.test/episode.mp3?x=1&y=2",
                    "type": "audio/mpeg",
                    "length": 123456,
                    "title": "Transcript",
                    "durationSeconds": 83,
                }
            ],
            "itunes": {
                "durationSeconds": 83,
                "season": 1,
                "episode": 4,
                "explicit": False,
                "summary": "details",
            },
        },
        {
            "id": "https://example.test/posts/2",
            "title": "",
            "summary": "",
            "content": "Plain & low\x01",
            "contentIsHtml": False,
        },
    ],
}
_PODCAST = {
    "title": "Media & news",
    "link": "https://example.test/show",
    "description": "<p>New episodes ]]> weekly</p>",
    "feedUrl": "https://example.test/show.xml",
    "language": "en",
    "copyright": "2026",
    "type": "serial",
    "lastBuildDate": "2026-05-01T12:00:00Z",
    "author": "Host",
    "imageUrl": "https://example.test/cover.png",
    "categories": [{"text": "Technology", "subText": "Tech News"}],
    "owner": {"name": "Host", "email": "host@example.test"},
    "episodes": [
        {
            "guid": "episode-1",
            "title": "First",
            "publishedAt": "2026-04-01T15:00:00Z",
            "durationSeconds": 3721.9,
            "episodeNumber": 1,
            "seasonNumber": 2,
            "episodeType": "trailer",
            "description": "Summary",
            "contentEncoded": "<p>Transcript</p>",
            "explicit": False,
            "author": "Speaker",
            "link": "https://example.test/episode/1",
            "enclosure": {
                "url": "https://cdn.example.test/a.mp3",
                "length": 9123.4,
                "type": "audio/mpeg",
            },
            "transcripts": [
                {
                    "url": "https://cdn.example.test/a.vtt",
                    "type": "text/vtt",
                    "language": "en",
                    "rel": "captions",
                }
            ],
        }
    ],
}


@pytest.mark.asyncio
async def test_feed_serializers_and_http_conditional_requests():
    calls = 0

    async def latest():
        nonlocal calls
        calls += 1
        return _ARTICLE_FEED

    handler = create_feed_handler(latest, extensions={"xml": "rss-2.0"})
    a, b = await asyncio.gather(
        handler({"extension": "RSS"}), handler({"extension": "xml"})
    )
    assert a == b and calls == 1
    assert a["status"] == 200 and a["headers"]["Cache-Control"] == "public, max-age=60"
    assert a["headers"]["Content-Type"] == "application/rss+xml; charset=utf-8"
    assert a["body"].startswith('<?xml version="1.0" encoding="UTF-8"?>\n')
    envelope = parse_feed(a["body"])
    assert envelope["items"][0]["enclosures"][0]["durationSeconds"] == 83
    cached = await handler({"extension": "rss", "ifNoneMatch": a["headers"]["ETag"]})
    assert cached == {
        "status": 304,
        "headers": {"ETag": a["headers"]["ETag"]},
        "body": "",
    }
    assert (await handler({"extension": "no-such-format"}))["status"] == 404
    assert (await handler({"extension": "atom"}))["status"] == 200 and calls == 2
    uncached = create_feed_handler(latest, cache_ttl_ms=0)
    assert (await uncached({"extension": "json"}))["headers"][
        "Cache-Control"
    ] == "no-store"
    assert (await uncached({"extension": "json"}))["status"] == 200 and calls == 4
    errors = []
    unavailable = create_feed_handler(lambda: {"items": []}, on_error=errors.append)
    assert (await unavailable({"extension": "rss"}))["status"] == 503
    assert isinstance(errors[0], FeedSerializeError)


@pytest.mark.asyncio
async def test_podcast_metadata_and_handler():
    async def load(id_):
        return _PODCAST if id_ == "featured" else None

    handler = create_podcast_feed_handler(load)
    missing = await handler({"params": {"id": "missing"}})
    assert missing == {
        "status": 404,
        "headers": {"Content-Type": "text/plain; charset=utf-8"},
        "body": "Podcast not found",
    }
    response = await handler({"params": {"id": "featured"}})
    assert response["status"] == 200
    assert 'rel="captions"' in response["body"] and "xmlns:podcast=" in response["body"]
    content = parse_feed(response["body"])
    assert content["items"][0]["enclosures"][0]["durationSeconds"] == 3721
    assert "podcast:transcript" not in serialize_podcast_rss(
        _PODCAST, include_podcast_namespace=False
    )
    assert format_itunes_duration(62.9) == "01:02"
    with pytest.raises(ValueError, match="non-negative"):
        format_itunes_duration(-1)


@pytest.mark.asyncio
async def test_published_typescript_feed_serialization_bytes_and_etag():
    root = os.getenv("MOLECULE_TEST_FEED_JS_DIR")
    node = shutil.which("node")
    if not root or not node:
        pytest.skip(
            "The original published serializers are needed for the differential test"
        )

    def original():
        result = subprocess.run(
            [
                node,
                "--input-type=module",
                "-e",
                """
import {createFeedHandler, serializeAtom1, serializeJsonFeed, serializeRss2} from '@molecule/api-feed-rss';
import {serializePodcastRss} from '@molecule/api-feed-podcast';
const source = JSON.parse(process.argv[1]);
const podcast = JSON.parse(process.argv[2]);
const versions = [serializeRss2(source), serializeRss2(source, {pretty: false}), serializeAtom1(source),
    serializeAtom1(source, {pretty: false}), serializeJsonFeed(source), serializeJsonFeed(source, {pretty: true}),
    serializePodcastRss(podcast), serializePodcastRss(podcast, {includePodcastNamespace: false})];
const handler = createFeedHandler({loadFeed: () => source});
console.log(JSON.stringify({versions, headers: (await handler({extension: 'rss'})).headers}));
""",
                json.dumps(_ARTICLE_FEED),
                json.dumps(_PODCAST),
            ],
            cwd=root,
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
        return json.loads(result.stdout)

    comparison = await asyncio.to_thread(original)
    assert comparison["versions"] == [
        serialize_rss2(_ARTICLE_FEED),
        serialize_rss2(_ARTICLE_FEED, pretty=False),
        serialize_atom1(_ARTICLE_FEED),
        serialize_atom1(_ARTICLE_FEED, pretty=False),
        serialize_json_feed(_ARTICLE_FEED),
        serialize_json_feed(_ARTICLE_FEED, pretty=True),
        serialize_podcast_rss(_PODCAST),
        serialize_podcast_rss(_PODCAST, include_podcast_namespace=False),
    ]
    ours = await create_feed_handler(lambda: _ARTICLE_FEED)({"extension": "rss"})
    assert ours["headers"] == comparison["headers"]
