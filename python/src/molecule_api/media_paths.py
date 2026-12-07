"""Constrain media paths before passing them to a renderer."""

import re
from pathlib import Path
from uuid import uuid4

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_SCHEME = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_SEPARATOR = re.compile(r"[\\/]")


def has_traversal_segment(value: str) -> bool:
    return ".." in _SEPARATOR.split(value)


def safe_media_path(value: object, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty string")
    if value.startswith("-") or _CONTROL.search(value) or has_traversal_segment(value):
        raise ValueError(f"{label} contains an invalid path character or segment")
    return value


def resolve_media_source(source: object, media_root: str | Path, label: str) -> str:
    candidate = safe_media_path(source, label)
    if _SCHEME.match(candidate):
        raise ValueError(f"{label} must refer to a local media file")
    root = Path(media_root).resolve(strict=True)
    try:
        reference = root / candidate
        if not reference.is_relative_to(root):
            raise ValueError(f"{label} must resolve inside the configured media root")
        target = reference.resolve(strict=True)
    except OSError:
        raise ValueError(f"{label} must refer to an existing media file") from None
    if target == root or not target.is_relative_to(root) or not target.is_file():
        raise ValueError(
            f"{label} must resolve to a file inside the configured media root"
        )
    return str(target)


def create_output_path(output_dir: str | Path, extension: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9]+", extension):
        raise ValueError("The media output extension is invalid")
    return str(Path(output_dir).resolve() / f"{uuid4()}.{extension}")
