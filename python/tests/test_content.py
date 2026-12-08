"""Verify content parsing, directory traversal, and draft validation."""

import asyncio
import json
import os
import shutil
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.markdown_content import MarkdownContent, split_front_matter
from molecule_api.content import (
    Content,
    ContentValidationError,
    is_content_validation_error,
)


async def test_markdown_core_and_configurable_directory_orders(tmp_path):
    content = Content(BondRegistry())
    assert not content.has_provider()
    with pytest.raises(LookupError):
        content.get_provider()
    content.set_provider(MarkdownContent())
    assert content.has_provider()
    source = "\ufeff---\r\ntitle: Workshop\r\ndate: 2026-03-01T04:30:00+02:00\r\nactive: on\r\n---\r\n\r\n# Notes"
    parts = split_front_matter(source, "Session.MD")
    assert parts.body == "# Notes" and parts.body_line == 7
    result = content.parse_content(
        {"path": "Session.MD", "source": source}, {"requiredFields": ["title"]}
    )
    assert result == {
        "slug": "session",
        "path": "Session.MD",
        "draft": False,
        "title": "Workshop",
        "date": "2026-03-01T02:30:00.000Z",
        "body": "# Notes",
        "frontMatter": {
            "title": "Workshop",
            "date": "2026-03-01T04:30:00+02:00",
            "active": "on",
        },
    }

    sub = tmp_path / "nested"
    sub.mkdir()
    (sub / "new.MARKDOWN").write_text(
        "---\nslug: latest\ndate: 2026-04-04\n---\nNew", encoding="utf-8"
    )
    (sub / "draft.md").write_text(
        "---\ndraft: true\ndate: 2026-05-01\n---\nDraft", encoding="utf-8"
    )
    (tmp_path / "alpha.md").write_text(
        "---\ndate: 2026-04-04\n---\nAlpha", encoding="utf-8"
    )
    (tmp_path / "plain.MD").write_text("Plain", encoding="utf-8")
    (tmp_path / "excluded.txt").write_text("Excluded", encoding="utf-8")
    assert [row["slug"] for row in await content.read_content_directory(tmp_path)] == [
        "alpha",
        "latest",
        "plain",
    ]
    assert [
        row["slug"]
        for row in await content.read_content_directory(
            tmp_path, {"includeDrafts": True}
        )
    ] == [
        "draft",
        "alpha",
        "latest",
        "plain",
    ]
    content.set_provider(
        MarkdownContent(
            extensions=(".txt",),
            recursive=False,
            slug_from="filename",
            draft_field="hidden",
            date_field="published",
        )
    )
    (tmp_path / "custom.txt").write_text(
        "---\nslug: different\nhidden: true\npublished: 2026-02-01\n---\nCustom",
        encoding="utf-8",
    )
    custom = await content.read_content_directory(tmp_path, {"includeDrafts": True})
    assert [row["slug"] for row in custom] == ["custom", "excluded"]
    assert custom[0]["draft"] and custom[0]["date"] == "2026-02-01T00:00:00.000Z"


async def test_markdown_validates_drafts_before_filtering(tmp_path):
    draft = tmp_path / "draft.md"
    draft.write_text("---\nslug: unique\ndraft: true\n---\nDraft", encoding="utf-8")
    published = tmp_path / "published.md"
    published.write_text("---\nslug: unique\n---\nPublished", encoding="utf-8")
    with pytest.raises(ContentValidationError, match="already used") as duplicate:
        await MarkdownContent().read_directory(tmp_path)
    assert is_content_validation_error(duplicate.value)
    assert duplicate.value.path == str(published)
    assert not is_content_validation_error(ValueError("other"))
    with pytest.raises(ContentValidationError, match="cannot be read"):
        await MarkdownContent().read_directory(tmp_path / "absent")


@pytest.mark.parametrize(
    ("source", "message", "line"),
    [
        ("---\nname: Broken", "never closed", 1),
        ("---\n- first\n- second\n---", "YAML mapping", 2),
        ("---\ntitle: First\ntitle: Second\n---", "not valid YAML", 3),
        ("---\nslug: Uppercase\n---", "lowercase", None),
        ("---\ndraft: 'true'\n---", "must be true or false", None),
        ("---\ndate: 'invalid'\n---", "is not a date", None),
        ("Plain", "missing or empty", None),
    ],
)
def test_invalid_markdown_reports_file_and_line(source, message, line):
    needed = {"requiredFields": ["title"]} if source == "Plain" else None
    with pytest.raises(ContentValidationError, match=message) as invalid:
        MarkdownContent().parse({"path": "example.md", "source": source}, needed)
    assert invalid.value.path == "example.md"
    assert invalid.value.line == line


async def test_markdown_frontmatter_and_directory_match_original_provider(tmp_path):
    node = shutil.which("node")
    root = Path(__file__).resolve().parents[2]
    source = root / "packages/api/bonds/content/markdown/src/provider.ts"
    oracle = Path(os.getenv("MOLECULE_TEST_MARKDOWN_JS_DIR", str(source.parents[1])))
    metadata = oracle / "node_modules/yaml/package.json"
    if node is None or not source.is_file() or not metadata.is_file():
        pytest.skip("Node, original Markdown provider, and its pinned YAML dependency are required")
    dependencies = json.loads(source.parents[1].joinpath("package.json").read_text())
    assert json.loads(metadata.read_text())["version"] == dependencies["dependencies"]["yaml"]
    sub = tmp_path / "nested"
    sub.mkdir()
    rich = """\ufeff---
    title: Books
    published: 2026-02-31T00:01:00+02:00
    slug: configured
    hidden: false
    base: &base {yes: true, rate: 1e2}
    child: {<<: *base, hex: 0x20, octal: 0o20, preserve: 1_000}
    mixed: {true: truth, 1: one, null: blank, [foo, bar]: complex}
    labels: {__proto__: safe, constructor: valid}
    ---

    # Content
    """
    rich = "\n".join(line.removeprefix("    ") for line in rich.split("\n"))
    (sub / "catalog.MD").write_text(rich, encoding="utf-8")
    (tmp_path / "draft.md").write_text("---\nhidden: true\n---\nDraft", encoding="utf-8")
    (tmp_path / "legacy.markdown").write_bytes(b"Body with \xff replacement")
    fixtures = [
        rich, "Body only\r\nNext", "---\npublished: 2025-12\n---\n",
        "---\n- not a mapping\n---", "---\nkey: x\nkey: y\n---",
        "---\npublished: invalid\n---", "---\nkey: never closes",
    ]
    script = """
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      registerHooks({resolve(name, context, next) {
        if (name === 'yaml') return next(name, {...context, parentURL: process.argv[2]});
        return next(name, context);
      }});
      const {createProvider, splitFrontMatter} = await import(process.argv[1]);
      const {directory, fixtures} = JSON.parse(readFileSync(0, 'utf8'));
      const provider = createProvider({draftField: 'hidden', dateField: 'published'});
      const path = 'fixture.Md';
      const parsed = fixtures.map(source => {
        try {
          return {record: provider.parse({path, source}), parts: splitFrontMatter(source, path)};
        } catch (error) {
          return {code: error.code, path: error.path, line: error.line ?? null};
        }
      });
      const included = await provider.readDirectory(directory, {includeDrafts: true});
      const published = await provider.readDirectory(directory, {includeDrafts: false});
      process.stdout.write(JSON.stringify({parsed, included, published}));
    """
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, source.as_uri(),
        (oracle / "package.json").as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={},
    )
    data, _ = await asyncio.wait_for(
        process.communicate(json.dumps({"fixtures": fixtures, "directory": str(tmp_path)}).encode()),
        10,
    )
    assert process.returncode == 0
    expected = json.loads(data)
    provider = MarkdownContent(draft_field="hidden", date_field="published")
    observed = []
    for source_text in fixtures:
        try:
            record = provider.parse({"path": "fixture.Md", "source": source_text})
            parts = split_front_matter(source_text, "fixture.Md")
            observed.append({"record": record, "parts": {
                "yaml": parts.yaml, "body": parts.body, "bodyLine": parts.body_line,
            }})
        except ContentValidationError as error:
            observed.append({"code": error.code, "path": error.path, "line": error.line})
    assert observed == expected["parsed"]
    assert await provider.read_directory(tmp_path, {"includeDrafts": True}) == expected["included"]
    assert await provider.read_directory(tmp_path) == expected["published"]
