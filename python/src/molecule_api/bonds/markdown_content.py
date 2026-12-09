"""Read Markdown files with YAML 1.2 front matter through the content bond."""

import asyncio
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from email.utils import parsedate_to_datetime
from os import PathLike, scandir
from os.path import splitext
from pathlib import Path
from typing import Literal

from ruamel.yaml import YAML
from ruamel.yaml.constructor import ConstructorError, SafeConstructor
from ruamel.yaml.error import YAMLError
from ruamel.yaml.nodes import MappingNode, ScalarNode, SequenceNode
from ruamel.yaml.resolver import VersionedResolver

from molecule_api.content import (
    ContentReadOptions,
    ContentRecord,
    ContentSource,
    ContentValidationError,
)
from molecule_api.js_values import js_string

SLUG_PATTERN = re.compile(r"[a-z0-9][a-z0-9-]*")
_UNSET = object()


class _CoreSchemaResolver(VersionedResolver):
    def resolve(self, kind, value, implicit):
        tag = super().resolve(kind, value, implicit)
        if kind is ScalarNode and self.processing_version == (1, 2):
            # The TypeScript package uses the YAML 1.2 core schema without merge keys.
            if tag in ("tag:yaml.org,2002:timestamp", "tag:yaml.org,2002:merge"):
                return self.DEFAULT_SCALAR_TAG
            if tag == "tag:yaml.org,2002:int" and not re.fullmatch(
                r"(?:[+-]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)", value
            ):
                return self.DEFAULT_SCALAR_TAG
            if tag == "tag:yaml.org,2002:float" and "_" in value:
                return self.DEFAULT_SCALAR_TAG
        return tag


def _flow_key(node) -> str:
    if isinstance(node, ScalarNode):
        return node.value if node.style not in ("'", '"') else json.dumps(node.value)
    if isinstance(node, SequenceNode):
        return "[ " + ", ".join(map(_flow_key, node.value)) + " ]" if node.value else "[]"
    if not node.value:
        return "{}"
    pairs = (f"{_flow_key(key)}: {_flow_key(value)}" for key, value in node.value)
    return "{ " + ", ".join(pairs) + " }"


class _CoreSchemaConstructor(SafeConstructor):
    """Resolve uniqueness on YAML scalar identity and expose object-compatible keys."""

    def construct_mapping(self, node, deep=False):
        if not isinstance(node, MappingNode) or self.resolver.processing_version != (1, 2):
            return super().construct_mapping(node, deep=deep)
        result = {}
        seen = set()
        for key, item in node.value:
            if isinstance(key, ScalarNode):
                value = self.construct_object(key, deep=True)
                kind = float if type(value) in (float, int) else type(value)
                identity = (kind, value)
                if identity in seen:
                    raise ConstructorError(
                        None, None, "mapping keys must be unique", key.start_mark
                    )
                seen.add(identity)
                name = "" if value is None else js_string(value)
            else:
                name = _flow_key(key)
            result[name] = self.construct_object(item, deep=deep)
        return result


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
    yaml.Resolver = _CoreSchemaResolver
    try:
        value = yaml.load(source)
    except (YAMLError, RecursionError) as error:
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
    return {js_string(key): item for key, item in value.items()}


_ISO_DATE = re.compile(r"[0-9]{4}(?:-[0-9]{2}(?:-[0-9]{2})?)?\Z")
_ISO_DAY = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})(.*)\Z")


def _parse_date(text: str) -> datetime:
    try:
        if _ISO_DATE.fullmatch(text):
            pieces = text.split("-")
            text += "-01" * (3 - len(pieces))
        return datetime.fromisoformat(text)
    except ValueError:
        # Date.parse normalizes a day from 29 through 31 past the month's end.
        if (parts := _ISO_DAY.fullmatch(text)) and 1 <= int(parts[3]) <= 31:
            start = datetime.fromisoformat(f"{parts[1]}-{parts[2]}-01{parts[4]}")
            return start + timedelta(days=int(parts[3]) - 1)
        return parsedate_to_datetime(text)


def _normalize_date(raw: object, path: str, field: str) -> str | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, datetime):
        value = raw
        date_only = False
    elif isinstance(raw, date):
        value = datetime.combine(raw, time.min)
        date_only = True
    else:
        text = js_string(raw).strip()
        date_only = bool(_ISO_DATE.fullmatch(text))
        try:
            value = _parse_date(text)
        except (ValueError, OverflowError):
            rendered = json.dumps(
                raw, ensure_ascii=False, separators=(",", ":"), default=str
            )
            raise ContentValidationError(
                path, f"{field} is not a date: {rendered}"
            ) from None
    if value.tzinfo is not None:
        value = value.astimezone(UTC)
    elif date_only:
        value = value.replace(tzinfo=UTC)
    else:
        value = datetime.fromtimestamp(value.timestamp(), UTC)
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
            else splitext(Path(path).name)[0].lower()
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
            files = sorted(
                self._files(directory),
                key=lambda path: str(path).encode("utf-16-be", "surrogatepass"),
            )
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
                {"source": path.read_bytes().decode("utf-8", errors="replace"), "path": str(path)},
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
