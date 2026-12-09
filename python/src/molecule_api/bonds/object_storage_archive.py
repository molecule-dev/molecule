"""Publish project tarballs through uploads and verify the stored bytes."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from hmac import compare_digest
from typing import NotRequired, TypedDict

from molecule_api.bond import BondRegistry
from molecule_api.bonds.archive_artifact import (
    DEFAULT_MAX_ARTIFACT_BYTES,
    DEFAULT_MAX_UNCOMPRESSED_BYTES,
    ArchiveArtifactError,
    pack_archive,
    path_collision_key,
    unpack_archive,
    validate_part_path,
)
from molecule_api.project_archive import (
    ArchiveInput,
    ArchivePart,
    ArchiveResult,
    ArchiveStatus,
    ArchiveVerification,
    RestoreInput,
    RestoreResult,
)
from molecule_api.uploads import (
    FileInfo,
    ReadableUploadProvider,
    UploadProvider,
    Uploads,
)


@dataclass(frozen=True)
class ObjectStorageArchiveConfig:
    uploads: UploadProvider | None = None
    verify_on_archive: bool = True
    allow_empty: bool = False
    max_artifact_bytes: int = DEFAULT_MAX_ARTIFACT_BYTES
    max_uncompressed_bytes: int = DEFAULT_MAX_UNCOMPRESSED_BYTES


class ArchiveOrphanCleanup(TypedDict):
    attempted: bool
    deleted: bool
    error: NotRequired[str]


class ObjectStorageArchiveResult(ArchiveResult):
    orphanCleanup: ArchiveOrphanCleanup


def _initial_verification() -> ArchiveVerification:
    return {
        "downloaded": False,
        "checksumMatched": False,
        "manifestParsed": False,
        "entriesMatched": False,
        "digestMatched": False,
    }


async def _chunks(artifact: bytes) -> AsyncIterator[bytes]:
    for offset in range(0, len(artifact), 1024 * 1024):
        yield artifact[offset : offset + 1024 * 1024]


class ObjectStorageProjectArchive:
    def __init__(
        self,
        config: ObjectStorageArchiveConfig | None = None,
        *,
        bonds: BondRegistry | None = None,
    ) -> None:
        self.config = config or ObjectStorageArchiveConfig()
        self._bonds = bonds
        if min(self.config.max_artifact_bytes, self.config.max_uncompressed_bytes) <= 0:
            raise ValueError("Project archive byte limits must be positive.")

    def set_default_archive_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _uploads(self) -> UploadProvider:
        if self.config.uploads is not None:
            return self.config.uploads
        if self._bonds is None:
            raise LookupError(
                "The project archive needs an uploads provider or an application registry."
            )
        return Uploads(self._bonds).get_provider()

    def _parts(self, request: ArchiveInput) -> list[ArchivePart]:
        minimum = request.get("minParts", 0 if self.config.allow_empty else 1)
        if (
            type(minimum) is not int
            or minimum < 0
            or (minimum == 0 and not self.config.allow_empty)
        ):
            raise ArchiveArtifactError(
                "The archive requires a valid minimum part count."
            )
        source = request["parts"]
        if len(source) < minimum or (not source and not self.config.allow_empty):
            raise ArchiveArtifactError(
                "The archive does not contain the minimum number of parts."
            )
        paths: set[str] = set()
        original: set[str] = set()
        size = 0
        normalized = []
        for part in source:
            path = part["path"]
            validate_part_path(path)
            canonical = path_collision_key(path)
            if canonical in paths:
                raise ArchiveArtifactError(
                    "The archive contains duplicate or colliding part paths."
                )
            paths.add(canonical)
            original.add(path)
            data = part["content"]
            if not isinstance(data, bytes):
                raise ArchiveArtifactError(
                    "Project archive parts require binary content."
                )
            size += len(data)
            normalized.append(part.copy())
        if not original.issuperset(request.get("requiredPaths", ())):
            raise ArchiveArtifactError("Required paths are missing from the archive.")
        if size > self.config.max_uncompressed_bytes:
            raise ArchiveArtifactError(
                "The archive exceeds the uncompressed byte limit."
            )
        return normalized

    async def _read(self, uploads: UploadProvider, storage_id: str) -> bytes | None:
        if not isinstance(uploads, ReadableUploadProvider):
            raise ArchiveArtifactError(
                "The uploads provider cannot read project archive data."
            )
        stream = None
        try:
            stream = await uploads.get_file(storage_id)
            if stream is None:
                return None
            output = bytearray()
            async for chunk in stream:
                if len(output) + len(chunk) > self.config.max_artifact_bytes:
                    raise ArchiveArtifactError(
                        "The stored archive exceeds the artifact byte limit."
                    )
                output.extend(chunk)
            return bytes(output)
        except ArchiveArtifactError:
            raise
        except Exception:  # noqa: BLE001 - provider exceptions may contain stored payload or credentials
            raise ArchiveArtifactError(
                "The stored archive could not be read."
            ) from None
        finally:
            if stream is not None and callable(
                close := getattr(stream, "aclose", None)
            ):
                with suppress(Exception):
                    await close()

    async def _verify(
        self,
        uploads: UploadProvider,
        storage_id: str,
        digest: bytes,
        count: int,
    ) -> ArchiveVerification:
        result = _initial_verification()
        try:
            stored = await self._read(uploads, storage_id)
            if stored is None:
                raise ArchiveArtifactError(
                    "The uploaded archive could not be found on read-back."
                )
            result["downloaded"] = True
            if not compare_digest(sha256(stored).digest(), digest):
                raise ArchiveArtifactError(
                    "The stored archive checksum does not match the upload."
                )
            result["checksumMatched"] = True
            await asyncio.to_thread(
                unpack_archive,
                stored,
                self.config.max_uncompressed_bytes,
                verification=result,
                expected_parts=count,
            )
        except ArchiveArtifactError as error:
            result["error"] = str(error)
        return result

    async def archive(self, request: ArchiveInput) -> ObjectStorageArchiveResult:
        uploads = self._uploads()
        parts = self._parts(request)
        created = (
            datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        )
        manifest, artifact = await asyncio.to_thread(
            pack_archive,
            request["projectId"],
            parts,
            created,
            request.get("metadata"),
            self.config.max_uncompressed_bytes,
        )
        if len(artifact) > self.config.max_artifact_bytes:
            raise ArchiveArtifactError("The archive exceeds the artifact byte limit.")
        try:
            file = uploads.upload(
                "archive",
                _chunks(artifact),
                FileInfo(
                    f"{request['projectId']}.tar.gz", "binary", "application/gzip"
                ),
            )
            await file.wait()
        except Exception:  # noqa: BLE001 - provider errors may include payload or credentials
            raise ArchiveArtifactError(
                "The project archive could not be uploaded."
            ) from None
        if not file.id:
            raise ArchiveArtifactError(
                "The uploads provider did not return an archive ID."
            )
        cleanup: ArchiveOrphanCleanup = {"attempted": False, "deleted": False}
        if self.config.verify_on_archive and isinstance(
            uploads, ReadableUploadProvider
        ):
            verification = await self._verify(
                uploads, file.id, sha256(artifact).digest(), len(parts)
            )
            if not verification["digestMatched"]:
                cleanup["attempted"] = True
                try:
                    await uploads.delete_file(file.id)
                    cleanup["deleted"] = True
                except Exception:  # noqa: BLE001 - report cleanup without leaking provider error bodies
                    cleanup["error"] = "The unverified archive could not be removed."
        else:
            verification = _initial_verification()
            verification["error"] = "Read-back verification is disabled or unavailable."
        return {
            "projectId": request["projectId"],
            "storageId": file.id,
            "manifest": manifest,
            "bytes": len(artifact),
            "verified": verification["digestMatched"],
            "verification": verification,
            "orphanCleanup": cleanup,
        }

    async def restore(self, request: RestoreInput) -> RestoreResult:
        storage_id = request["storageId"]
        if not storage_id:
            raise ArchiveArtifactError("Restoring an archive requires its stored ID.")
        data = await self._read(self._uploads(), storage_id)
        if data is None:
            raise ArchiveArtifactError("No project archive exists for that stored ID.")
        manifest, parts = await asyncio.to_thread(
            unpack_archive, data, self.config.max_uncompressed_bytes
        )
        return {"projectId": request["projectId"], "manifest": manifest, "parts": parts}

    async def status(self, storage_id: str) -> ArchiveStatus | None:
        data = await self._read(self._uploads(), storage_id)
        if data is None:
            return None
        manifest, _parts = await asyncio.to_thread(
            unpack_archive, data, self.config.max_uncompressed_bytes
        )
        return {
            "projectId": manifest["projectId"],
            "storageId": storage_id,
            "archivedAt": manifest["createdAt"],
            "bytes": len(data),
            "manifest": manifest,
        }

    async def remove(self, storage_id: str) -> None:
        if not storage_id:
            raise ArchiveArtifactError("Removing an archive requires its stored ID.")
        try:
            await self._uploads().delete_file(storage_id)
        except Exception:  # noqa: BLE001 - provider errors may include storage configuration
            raise ArchiveArtifactError(
                "The project archive could not be removed."
            ) from None
