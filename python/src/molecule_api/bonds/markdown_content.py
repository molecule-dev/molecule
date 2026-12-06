"""Read Markdown files with YAML 1.2 front matter through the content bond."""

import asyncio
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time
from email.utils import parsedate_to_datetime
from os import PathLike, scandir
from pathlib import Path
from typing import Literal

from ruamel.yaml import YAML
from ruamel.yaml.constructor import SafeConstructor
from ruamel.yaml.error import YAMLError

from molecule_api.content import (
    ContentReadOptions,
    ContentRecord,
    ContentSource,
    ContentValidationError,
)

SLUG_PATTERN = re.compile(r"[a-z0-9][a-z0-9-]*")
_UNSET = object()


class _CoreSchemaConstructor(SafeConstructor):
    """Keep YAML 1.2 core schema dates as text in parsed metadata."""


_CoreSchemaConstructor.add_constructor(
    "tag:yaml.org,2002:timestamp",
    _CoreSchemaConstructor.construct_scalar,
)


@dataclass(frozen=True)
class FrontMatter:
    yaml: str | None
    body: str
    body_line: int


def split_front_matter(source: str, path: str) -> FrontMatter:
    """Split an optional leading YAML block and return the first body line."""
    text = source.removeprefix("\ufeff")
    lines = re.split(r"\r?\n", text)
    if lines[0].strip() != "---":
        return FrontMatter(None, text, 1)
    end = next(
        (index for index in range(1, len(lines)) if lines[index].strip() == "---"), None
    )
    if end is None:
        raise ContentValidationError(
            path, "front matter opened with --- but never closed", 1
        )
    start = end + 1
    if start < len(lines) and lines[start] == "":
        start += 1
    return FrontMatter("\n".join(lines[1:end]), "\n".join(lines[start:]), start + 1)


def parse_front_matter(source: str, path: str) -> dict[str, object]:
    """Parse a YAML mapping and add the leading fence to its error line number."""
    if not source.strip():
        return {}
    yaml = YAML(typ="safe", pure=True)
    yaml.Constructor = _CoreSchemaConstructor
    try:
        value = yaml.load(source)
    except YAMLError as error:
        mark = getattr(error, "problem_mark", None)
        line = mark.line + 2 if mark is not None else None
        reason = getattr(error, "problem", None) or "malformed YAML document"
        raise ContentValidationError(
            path, f"front matter is not valid YAML: {reason}", line
        ) from None
    if not isinstance(value, dict):
        raise ContentValidationError(
            path, "front matter must be a YAML mapping (key: value lines)", 2
        )
    return {str(key): item for key, item in value.items()}


def _normalize_date(raw: object, path: str, field: str) -> str | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, datetime):
        value = raw
    elif isinstance(raw, date):
        value = datetime.combine(raw, time.min)
    else:
        text = str(raw)
        try:
            value = datetime.fromisoformat(text)
        except ValueError:
            try:
                value = parsedate_to_datetime(text)
            except ValueError:
                raise ContentValidationError(path, f"{field} is not a date") from None
    value = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


class MarkdownContent:
    """Validate metadata and load ordered, draft-aware Markdown records."""

    name = "markdown"

    def __init__(
        self,
        *,
        extensions: Sequence[str] = (".md", ".markdown"),
        recursive: bool = True,
        slug_from: Literal["frontMatter", "filename"] = "frontMatter",
        draft_field: str = "draft",
        date_field: str = "date",
    ) -> None:
        self._extensions = frozenset(extension.lower() for extension in extensions)
        self._recursive = recursive
        self._front_matter_slug = slug_from == "frontMatter"
        self._draft_field = draft_field
        self._date_field = date_field

    def parse(
        self, item: ContentSource, options: ContentReadOptions | None = None
    ) -> ContentRecord:
        path = item["path"]
        parts = split_front_matter(item["source"], path)
        metadata = parse_front_matter(parts.yaml or "", path)
        for field in (options or {}).get("requiredFields", ()):
            value = metadata.get(field)
            if value is None or (isinstance(value, str) and not value.strip()):
                raise ContentValidationError(
                    path, f'required front-matter field "{field}" is missing or empty'
                )
        slug = (
            metadata["slug"]
            if self._front_matter_slug and "slug" in metadata
            else Path(path).stem.lower()
        )
        if not isinstance(slug, str):
            raise ContentValidationError(path, "slug must be a string")
        if SLUG_PATTERN.fullmatch(slug) is None:
            raise ContentValidationError(
                path,
                f'slug "{slug}" is not lowercase letters, digits and hyphens starting with a letter or digit',
            )
        draft = metadata.get(self._draft_field, _UNSET)
        if draft is not _UNSET and not isinstance(draft, bool):
            raise ContentValidationError(
                path, f"{self._draft_field} must be true or false"
            )
        record: ContentRecord = {
            "slug": slug,
            "path": path,
            "frontMatter": metadata,
            "body": parts.body,
            "draft": draft is True,
        }
        normalized = _normalize_date(
            metadata.get(self._date_field), path, self._date_field
        )
        if normalized is not None:
            record["date"] = normalized
        if isinstance(title := metadata.get("title"), str):
            record["title"] = title
        return record

    async def read_directory(
        self, directory: str | PathLike[str], options: ContentReadOptions | None = None
    ) -> list[ContentRecord]:
        return await asyncio.to_thread(
            self._read_directory, Path(directory), options or {}
        )

    def _files(self, directory: Path) -> list[Path]:
        files = []
        with scandir(directory) as entries:
            for entry in entries:
                path = Path(entry.path)
                if entry.is_dir(follow_symlinks=False):
                    if self._recursive:
                        files.extend(self._files(path))
                elif path.suffix.lower() in self._extensions:
                    files.append(path)
        return files

    def _read_directory(
        self, directory: Path, options: ContentReadOptions
    ) -> list[ContentRecord]:
        try:
            files = sorted(self._files(directory))
        except NotADirectoryError:
            raise ContentValidationError(
                str(directory), "content path is not a directory"
            ) from None
        except OSError as error:
            raise ContentValidationError(
                str(directory), f"content directory cannot be read: {error.strerror}"
            ) from None
        records = []
        seen: dict[str, str] = {}
        for path in files:
            record = self.parse(
                {"source": path.read_bytes().decode("utf-8"), "path": str(path)},
                options,
            )
            slug = record["slug"]
            if slug in seen:
                raise ContentValidationError(
                    str(path), f'slug "{slug}" is already used by {seen[slug]}'
                )
            seen[slug] = str(path)
            if not record["draft"] or options.get("includeDrafts", False):
                records.append(record)
        records.sort(key=lambda record: record["slug"])
        records.sort(key=lambda record: record.get("date", ""), reverse=True)
        return records
