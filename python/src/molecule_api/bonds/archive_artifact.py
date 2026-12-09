"""Molecule format-3 archive framing, manifests, and verified tar contents."""

import gzip
import json
import re
import tarfile
import unicodedata
import zlib
from collections.abc import Mapping, Sequence
from hashlib import sha256
from hmac import compare_digest
from io import BytesIO
from typing import cast

from molecule_api.project_archive import (
    ARCHIVE_FORMAT_VERSION,
    ArchiveManifest,
    ArchiveManifestEntry,
    ArchivePart,
    ArchiveVerification,
)

MANIFEST_ENTRY = "manifest.json"
PART_PREFIX = "parts/"
DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024
DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024
_BLOCK = 512
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_DRIVE = re.compile(r"[a-zA-Z]:")
_HEADER_KEYS = {
    "formatVersion",
    "projectId",
    "createdAt",
    "parts",
    "entries",
    "metadata",
}
_ENTRY_KEYS = {"path", "bytes", "kind", "meta"}


class ArchiveArtifactError(ValueError):
    pass


def path_collision_key(path: str) -> str:
    return unicodedata.normalize("NFC", path).lower()


def validate_part_path(path: str) -> None:
    if (
        not isinstance(path, str)
        or not path
        or "\0" in path
        or "\\" in path
        or _DRIVE.match(path)
        or any(
            segment in ("", ".", "..") or segment != segment.strip()
            for segment in path.split("/")
        )
    ):
        raise ArchiveArtifactError(
            "Archive paths must be canonical relative POSIX file paths."
        )
    try:
        path.encode("utf-8")
    except UnicodeError:
        raise ArchiveArtifactError("Archive paths must be valid UTF-8.") from None


def _order(value: str) -> bytes:
    return value.encode("utf-16-be", errors="surrogatepass")


def _json(value: object, *, indent: int | None = None) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        indent=indent,
        separators=(",", ":") if indent is None else None,
    ).encode(errors="backslashreplace")


def _pairs(values: Mapping[str, str] | None) -> list[list[str]] | None:
    return (
        [[key, values[key]] for key in sorted(values, key=_order)]
        if values is not None
        else None
    )


def _mode(part: ArchivePart) -> int:
    return part.get("mode", 0o644) & 0o777


def _index(parts: Sequence[ArchivePart]) -> list[ArchiveManifestEntry]:
    entries: list[ArchiveManifestEntry] = []
    for part in parts:
        entry: ArchiveManifestEntry = {
            "path": part["path"],
            "bytes": len(part["content"]),
        }
        if "kind" in part:
            entry["kind"] = part["kind"]
        if "meta" in part:
            entry["meta"] = part["meta"].copy()
        entries.append(entry)
    return entries


def parts_digest(parts: Sequence[ArchivePart], manifest: ArchiveManifest) -> str:
    sorted_parts = sorted(parts, key=lambda part: _order(part["path"]))
    digest = sha256()
    for part in sorted_parts:
        data = part["content"]
        digest.update(f"{part['path']}\0{_mode(part):o}\0{len(data)}\0".encode())
        digest.update(data)
        digest.update(b"\0")
    index = _json(
        [
            [
                entry["path"],
                entry["bytes"],
                entry.get("kind"),
                _pairs(entry.get("meta")),
            ]
            for entry in _index(sorted_parts)
        ]
    )
    header = _json(
        [
            manifest["formatVersion"],
            manifest["projectId"],
            manifest["createdAt"],
            manifest["parts"]["count"],
            manifest["parts"]["bytes"],
            _pairs(manifest.get("metadata")),
        ]
    )
    for label, content in (
        (b"\0manifest-entries\0", index),
        (b"\0manifest-header\0", header),
    ):
        digest.update(label)
        digest.update(str(len(content)).encode("ascii"))
        digest.update(b"\0")
        digest.update(content)
    return digest.hexdigest()


def _metadata(value: object) -> bool:
    return isinstance(value, dict) and all(
        isinstance(key, str) and isinstance(item, str) for key, item in value.items()
    )


def _no_duplicates(pairs: list[tuple[str, object]]) -> dict[str, object]:
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ArchiveArtifactError("The archive manifest contains duplicate keys.")
    return values


def _parse_manifest(data: bytes) -> ArchiveManifest:
    try:
        raw = json.loads(data.decode("utf-8"), object_pairs_hook=_no_duplicates)
    except (ValueError, UnicodeError, RecursionError):
        raise ArchiveArtifactError("The archive manifest is unreadable.") from None
    if (
        not isinstance(raw, dict)
        or set(raw) - _HEADER_KEYS
        or type(raw.get("formatVersion")) is not int
        or raw["formatVersion"] != ARCHIVE_FORMAT_VERSION
        or not isinstance(raw.get("projectId"), str)
        or not isinstance(raw.get("createdAt"), str)
        or not isinstance(raw.get("entries"), list)
        or ("metadata" in raw and not _metadata(raw["metadata"]))
    ):
        raise ArchiveArtifactError(
            "The archive manifest is malformed or uses an unsupported format."
        )
    stats = raw.get("parts")
    if (
        not isinstance(stats, dict)
        or set(stats) != {"count", "bytes", "sha256"}
        or type(stats["count"]) is not int
        or stats["count"] < 0
        or type(stats["bytes"]) is not int
        or stats["bytes"] < 0
        or not isinstance(stats["sha256"], str)
        or not _SHA256.fullmatch(stats["sha256"])
    ):
        raise ArchiveArtifactError(
            "The archive manifest totals or digest are malformed."
        )
    for entry in raw["entries"]:
        if (
            not isinstance(entry, dict)
            or set(entry) - _ENTRY_KEYS
            or not isinstance(entry.get("path"), str)
            or type(entry.get("bytes")) is not int
            or entry["bytes"] < 0
            or ("kind" in entry and not isinstance(entry["kind"], str))
            or ("meta" in entry and not _metadata(entry["meta"]))
        ):
            raise ArchiveArtifactError(
                "The archive manifest has a malformed part index."
            )
        validate_part_path(entry["path"])
    return cast(ArchiveManifest, raw)


def _tar_members(data: bytes) -> dict[str, tuple[int, bytes]]:
    if len(data) < _BLOCK or len(data) % _BLOCK:
        raise ArchiveArtifactError("The tar artifact is incomplete.")
    members: dict[str, tuple[int, bytes]] = {}
    paths: set[str] = set()
    offset = 0
    while offset < len(data):
        header = data[offset : offset + _BLOCK]
        if not any(header):
            if any(data[offset:]):
                raise ArchiveArtifactError(
                    "The tar contains data after its end marker."
                )
            return members
        if header[257:262] != b"ustar" or header[156:157] not in (
            tarfile.REGTYPE,
            tarfile.AREGTYPE,
        ):
            raise ArchiveArtifactError(
                "The tar contains an unsupported member type or header."
            )
        try:
            info = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
        except (tarfile.HeaderError, UnicodeError, ValueError):
            raise ArchiveArtifactError("A tar header is malformed.") from None
        name = info.name
        if name != MANIFEST_ENTRY:
            if not name.startswith(PART_PREFIX):
                raise ArchiveArtifactError("The tar contains an unexpected member.")
            validate_part_path(name.removeprefix(PART_PREFIX))
        key = path_collision_key(name)
        if key in paths:
            raise ArchiveArtifactError(
                "The tar contains duplicate or colliding part paths."
            )
        paths.add(key)
        start = offset + _BLOCK
        if info.size < 0 or start + info.size > len(data):
            raise ArchiveArtifactError("The tar contains a truncated member.")
        members[name] = (info.mode & 0o777, data[start : start + info.size])
        offset = start + ((info.size + _BLOCK - 1) // _BLOCK) * _BLOCK
    raise ArchiveArtifactError("The tar lacks its end marker.")


def _tar_entry(output: BytesIO, path: str, data: bytes, mode: int) -> None:
    info = tarfile.TarInfo(path)
    info.mode = mode
    info.size = len(data)
    try:
        output.write(
            info.tobuf(tarfile.USTAR_FORMAT, encoding="utf-8", errors="strict")
        )
    except (UnicodeError, ValueError):
        raise ArchiveArtifactError(
            "An archive part is outside the ustar format limits."
        ) from None
    output.write(data)
    output.write(b"\0" * (-len(data) % _BLOCK))


def pack_archive(
    project_id: str,
    parts: Sequence[ArchivePart],
    created_at: str,
    metadata: dict[str, str] | None,
    max_uncompressed_bytes: int,
) -> tuple[ArchiveManifest, bytes]:
    ordered = sorted(parts, key=lambda part: _order(part["path"]))
    count, size = len(ordered), sum(len(part["content"]) for part in ordered)
    manifest: ArchiveManifest = {
        "formatVersion": ARCHIVE_FORMAT_VERSION,
        "projectId": project_id,
        "createdAt": created_at,
        "parts": {"count": count, "bytes": size, "sha256": ""},
        "entries": _index(ordered),
    }
    if metadata is not None:
        manifest["metadata"] = metadata.copy()
    manifest["parts"]["sha256"] = parts_digest(ordered, manifest)
    header = _json(manifest, indent=2)
    body_lengths = [len(header), *(len(part["content"]) for part in ordered)]
    bound = 2 * _BLOCK + sum(
        _BLOCK + ((length + _BLOCK - 1) // _BLOCK) * _BLOCK for length in body_lengths
    )
    if bound > max_uncompressed_bytes:
        raise ArchiveArtifactError("The archive exceeds the uncompressed byte limit.")
    with BytesIO() as output:
        _tar_entry(output, MANIFEST_ENTRY, header, 0o644)
        for part in ordered:
            _tar_entry(output, PART_PREFIX + part["path"], part["content"], _mode(part))
        output.write(b"\0" * (2 * _BLOCK))
        return manifest, gzip.compress(output.getvalue(), mtime=0)


def unpack_archive(
    artifact: bytes,
    max_uncompressed_bytes: int,
    *,
    verification: ArchiveVerification | None = None,
    expected_parts: int | None = None,
) -> tuple[ArchiveManifest, list[ArchivePart]]:
    try:
        with gzip.GzipFile(fileobj=BytesIO(artifact)) as stream:
            data = stream.read(max_uncompressed_bytes + 1)
    except (EOFError, OSError, zlib.error):
        raise ArchiveArtifactError("The gzip archive is malformed.") from None
    if len(data) > max_uncompressed_bytes:
        raise ArchiveArtifactError("The archive exceeds the uncompressed byte limit.")
    members = _tar_members(data)
    manifest_entry = members.pop(MANIFEST_ENTRY, None)
    if manifest_entry is None:
        raise ArchiveArtifactError("The tar contains no archive manifest.")
    manifest = _parse_manifest(manifest_entry[1])
    if verification is not None:
        verification["manifestParsed"] = True
    if len(members) != manifest["parts"]["count"] or (
        expected_parts is not None and len(members) != expected_parts
    ):
        raise ArchiveArtifactError(
            "The manifest's part count does not match the archive."
        )
    if verification is not None:
        verification["entriesMatched"] = True
    if (
        sum(len(content) for _, content in members.values())
        != manifest["parts"]["bytes"]
    ):
        raise ArchiveArtifactError(
            "The manifest's byte count does not match the archive."
        )
    parts = []
    for row in manifest["entries"]:
        name = row["path"]
        entry = members.pop(PART_PREFIX + name, None)
        if entry is None or len(entry[1]) != row["bytes"]:
            raise ArchiveArtifactError(
                "The manifest index does not match the archive members."
            )
        part: ArchivePart = {"path": name, "mode": entry[0], "content": entry[1]}
        if "kind" in row:
            part["kind"] = row["kind"]
        if "meta" in row:
            part["meta"] = row["meta"]
        parts.append(part)
    if members:
        raise ArchiveArtifactError("The archive contains unindexed parts.")
    if not compare_digest(parts_digest(parts, manifest), manifest["parts"]["sha256"]):
        raise ArchiveArtifactError(
            "The archive part digest does not match the manifest."
        )
    if verification is not None:
        verification["digestMatched"] = True
    return manifest, sorted(parts, key=lambda part: _order(part["path"]))
