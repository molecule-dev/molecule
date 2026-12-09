"""Verify sitemap and feed bytes against the original XML provider."""

import asyncio
import json
import shutil
import subprocess
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.xml_sitemap import (
    XmlSitemap,
    escape_xml,
    to_iso_date,
    to_rfc822,
)
from molecule_api.sitemap import Sitemaps


async def test_sitemap_scope_reset_and_date_conversion():
    sitemaps = Sitemaps(BondRegistry())
    assert not sitemaps.has_provider()
    with pytest.raises(LookupError):
        await sitemaps.generate()
    sitemaps.set_provider(XmlSitemap())
    assert sitemaps.has_provider()
    sitemaps.add_url({"loc": "https://example.test/?source=a&tag=b", "priority": 0})
    first = await sitemaps.generate()
    assert (
        "https://example.test/?source=a&amp;tag=b" in first
        and "<priority>0</priority>" in first
    )
    assert "<url>" not in await sitemaps.generate()
    assert (
        escape_xml('<tag quote="true"> & it\'s prose')
        == "&lt;tag quote=&quot;true&quot;&gt; &amp; it&apos;s prose"
    )
    local = datetime(2026, 12, 1, 14, 0, tzinfo=timezone(timedelta(hours=2)))
    assert to_iso_date(local) == "2026-12-01T12:00:00.000Z"
    assert to_rfc822(local) == "Tue, 01 Dec 2026 12:00:00 GMT"
    assert to_rfc822(local.replace(tzinfo=UTC)) == "Tue, 01 Dec 2026 14:00:00 GMT"
    assert to_rfc822("invalid") == "Invalid Date"


@pytest.mark.parametrize("pretty", [False, True])
async def test_native_xml_matches_original_provider_byte_for_byte(pretty):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/sitemap/xml/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the TypeScript sitemap source are required for interoperability"
        )
    stylesheet = "https://example.test/sitemap.xsl?v=4&theme=paper"
    url = {
        "loc": "https://example.test/?source=a&tag=b",
        "lastmod": "2026-01-01T03:04:05Z",
        "changefreq": "monthly",
        "priority": 0.5,
        "alternates": [{"hreflang": "et", "href": "https://example.test/et"}],
        "images": [
            {
                "loc": "https://example.test/illustration.png",
                "caption": "Images > words",
                "title": "It's a photo",
            }
        ],
    }
    indexes = [
        "https://example.test/sitemap.xml",
        "https://example.test/sitemap-news.xml",
    ]
    rss = {
        "title": 'News & "stories"',
        "description": "A local feed",
        "link": "https://example.test/",
        "language": "en",
        "items": [
            {
                "title": "New",
                "description": "<p>News</p>",
                "link": "https://example.test/posts/one",
                "pubDate": "2026-12-01T14:00:00+02:00",
                "categories": ["local", "research"],
            }
        ],
    }
    atom = {
        "id": "feed",
        "title": "My feed",
        "link": "https://example.test/",
        "subtitle": "Notes from town",
        "updated": "2026-12-01T14:00:00+02:00",
        "author": {"name": "Alice", "email": "author@example.test"},
        "entries": [
            {
                "title": "Hello",
                "link": "https://example.test/hello",
                "summary": "A summary",
                "content": "<p>Welcome!</p>",
                "author": {"name": "Bob"},
                "categories": ["learning"],
            }
        ],
    }
    instruction = f"""
import {{ readFileSync }} from 'node:fs'
import {{ registerHooks }} from 'node:module'
registerHooks({{
  resolve(specifier, context, next) {{
    return next(specifier === './xml.js' ? './xml.ts' : specifier, context)
  }},
}})
const {{ createProvider }} = await import({json.dumps(source.as_uri())})
const {{ pretty, stylesheet, url, indexes, rss, atom }} = JSON.parse(readFileSync(0, 'utf8'))
const provider = createProvider({{ pretty, xslUrl: stylesheet }})
provider.addUrl(url)
process.stdout.write(JSON.stringify([
  await provider.generate(), await provider.generate(), await provider.generateIndex(indexes),
  await provider.rss(rss), await provider.atom(atom),
]))
"""
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--experimental-strip-types",
            "--input-type=module",
            "--eval",
            instruction,
        ],
        input=json.dumps(
            {
                "pretty": pretty,
                "stylesheet": stylesheet,
                "url": url,
                "indexes": indexes,
                "rss": rss,
                "atom": atom,
            }
        ),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    sitemaps = Sitemaps(BondRegistry())
    sitemaps.set_provider(XmlSitemap(pretty=pretty, xsl_url=stylesheet))
    sitemaps.add_url(url)
    assert [
        await sitemaps.generate(),
        await sitemaps.generate(),
        await sitemaps.generate_index(indexes),
        await sitemaps.rss(rss),
        await sitemaps.atom(atom),
    ] == json.loads(result.stdout)
