"""Native PGlite data-directory archives with reload and row-count verification."""

import asyncio
import fcntl
import gzip
import inspect
import json
import os
import re
import shutil
import tarfile
import zlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from hashlib import sha256
from hmac import compare_digest
from importlib.resources import as_file, files
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Self, TypedDict
from urllib.parse import quote

from molecule_api.bond import BondRegistry
from molecule_api.bonds.archive_artifact import validate_part_path
from molecule_api.bonds.archive_database_config import (
    DatabaseEntries,
    database_entries_from_environment,
)
from molecule_api.bonds.pglite import PGlitePool
from molecule_api.project_archive import (
    ArchivePart,
    ProjectExternalStateCapture,
    ProjectExternalStateCaptureInput,
    ProjectExternalStateRecord,
    ProjectExternalStateRestoreInput,
)

_MEMORY = "memory://"
_FORMAT = "pglite-datadir-tar-gzip"
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_LOCKFILE = ".molecule-pglite.lock"


class _Report(TypedDict):
    tables: dict[str, str]
    postgresVersion: str


def _tables(value: object) -> dict[str, str]:
    if not isinstance(value, dict) or any(
        not isinstance(key, str) or not isinstance(row, str)
        for key, row in value.items()
    ):
        raise ValueError("The PGlite archive has an invalid table-count report.")
    return dict(value)


def _report(value: object) -> _Report:
    if not isinstance(value, dict):
        raise TypeError("The PGlite engine returned an invalid archive report.")
    counts = _tables(value.get("tables"))
    version = value.get("postgresVersion", "")
    if not isinstance(version, str):
        raise TypeError("The PGlite engine returned an invalid version.")
    return {"tables": counts, "postgresVersion": version}


def _validated_tar(artifact: bytes, maximum: int) -> bytes:
    try:
        with gzip.GzipFile(fileobj=BytesIO(artifact)) as compressed:
            content = compressed.read(maximum + 1)
    except (EOFError, OSError, zlib.error):
        raise ValueError("The PGlite data-directory gzip is malformed.") from None
    if len(content) > maximum:
        raise ValueError("The PGlite data directory exceeds the configured byte limit.")
    names = set()
    try:
        with tarfile.open(fileobj=BytesIO(content), mode="r:") as archive:
            for entry in archive:
                # Native PGlite dumps root their member names in the engine's virtual filesystem.
                name = entry.name.removeprefix("/").removeprefix("./")
                validate_part_path(name)
                if (
                    entry.pax_headers
                    or not (entry.isfile() or entry.isdir())
                    or name in names
                ):
                    raise ValueError(
                        "The PGlite data directory contains an unsupported or duplicate member."
                    )
                names.add(name)
    except (tarfile.TarError, UnicodeError):
        raise ValueError("The PGlite data-directory tar is malformed.") from None
    if "PG_VERSION" not in names:
        raise ValueError("The PGlite archive has no PostgreSQL version file.")
    return content


@asynccontextmanager
async def _acquire_directory(path: Path, timeout: float) -> AsyncIterator[None]:
    with (path / _LOCKFILE).open("a+b") as lock:
        try:
            async with asyncio.timeout(timeout):
                while True:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        await asyncio.sleep(0.1)
        except TimeoutError:
            raise RuntimeError(
                "The configured PGlite data directory is busy."
            ) from None
        yield


class PGliteExternalState:
    kind = "pglite"

    def __init__(
        self,
        data_dirs: DatabaseEntries,
        *,
        pool: PGlitePool | None = None,
        node_packages: str | None = None,
        acquire_timeout_ms: float = 30_000,
        max_data_dir_bytes: int = 2 * 1024**3,
    ) -> None:
        self._data_dirs = data_dirs
        self._pool = pool
        self._node_packages = node_packages
        if max_data_dir_bytes <= 0 or acquire_timeout_ms <= 0:
            raise ValueError("PGlite archive limits and timeouts must be positive.")
        self._timeout = acquire_timeout_ms / 1000
        self._maximum = max_data_dir_bytes

    @classmethod
    def from_environment(cls) -> Self:
        return cls(database_entries_from_environment(cls.kind))

    def set_default_archive_bonds(self, bonds: BondRegistry) -> None:
        pool = bonds.get("database")
        if self._pool is None and isinstance(pool, PGlitePool):
            self._pool = pool

    async def _declared(self, project_id: str) -> list[str]:
        values = self._data_dirs(project_id)
        if inspect.isawaitable(values):
            values = await values
        if not isinstance(values, (list, tuple)) or any(
            not isinstance(value, str) or not value for value in values
        ):
            raise ValueError(
                "data_dirs must return a list or tuple of PGlite data directories."
            )
        directories = []
        for entry in values:
            if entry == _MEMORY:
                directories.append(entry)
            elif "://" in entry:
                raise ValueError(
                    "PGlite archive supports local directories and memory://."
                )
            else:
                directories.append(str(Path(entry).expanduser().resolve()))
        if len(set(directories)) != len(directories):
            raise ValueError("data_dirs returned duplicate PGlite databases.")
        return directories

    async def _tool(self, action: str, data_directory: str, artifact: Path) -> _Report:
        packages = (
            self._node_packages
            or (
                self._pool.node_packages
                if self._pool is not None
                else os.getenv("PGLITE_NODE_PACKAGES")
            )
            or os.getcwd()
        )
        executable = shutil.which("node")
        if executable is None:
            raise RuntimeError(
                "The PGlite archive requires Node.js and the pinned PGlite package."
            )
        script = files("molecule_api.bonds").joinpath("pglite_archive.mjs")
        with as_file(script) as path:
            process = await asyncio.create_subprocess_exec(
                executable,
                str(path),
                action,
                data_directory,
                str(artifact),
                packages,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env={"PATH": os.environ.get("PATH", os.defpath), "TZ": "UTC"},
            )
            try:
                async with asyncio.timeout(self._timeout):
                    output, _ = await process.communicate()
            except BaseException:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
                raise
        if process.returncode:
            raise RuntimeError(
                "The PGlite engine could not process its data-directory archive."
            )
        try:
            raw = json.loads(output)
        except (ValueError, UnicodeError):
            raise RuntimeError(
                "The PGlite engine returned an unreadable archive report."
            ) from None
        return _report(raw)

    async def _snapshot(self, path: Path, destination: Path) -> _Report:
        if self._pool is not None and self._pool.active_data_directory == path:
            return _report(
                await self._pool.capture_data_directory(destination, self._timeout)
            )
        async with _acquire_directory(path, self._timeout):
            return await self._tool("capture", str(path), destination)

    async def _inflate_to(self, artifact: bytes, output: Path) -> None:
        data = await asyncio.to_thread(_validated_tar, artifact, self._maximum)
        await asyncio.to_thread(output.write_bytes, data)

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture:
        directories = await self._declared(request["projectId"])
        for data_dir in directories:
            if data_dir != _MEMORY and not Path(data_dir, "PG_VERSION").is_file():
                raise ValueError(
                    "A configured PGlite path does not contain a database."
                )
        parts: list[ArchivePart] = []
        records: list[ProjectExternalStateRecord] = []
        with TemporaryDirectory(dir=request["workDir"]) as staging:
            for data_dir in directories:
                if data_dir == _MEMORY:
                    records.append(
                        {"kind": self.kind, "id": _MEMORY, "detail": {"durable": False}}
                    )
                    continue
                archive, tar = (
                    Path(staging, "snapshot.gz").resolve(),
                    Path(staging, "snapshot.tar").resolve(),
                )
                proof = await self._snapshot(Path(data_dir), archive)
                content = await asyncio.to_thread(archive.read_bytes)
                await self._inflate_to(content, tar)
                reloaded = await self._tool("load", _MEMORY, tar)
                if reloaded["tables"] != proof["tables"]:
                    raise ValueError(
                        "The reloaded PGlite snapshot does not match recorded tables and sequences."
                    )
                digest = sha256(content).hexdigest()
                encoded = quote(data_dir, safe="!~*'()")
                path = f"database/pglite/{encoded}.tar.gz"
                parts.append(
                    {
                        "path": path,
                        "content": content,
                        "kind": "database",
                        "meta": {
                            "engine": self.kind,
                            "dataDir": data_dir,
                            "format": _FORMAT,
                            "sha256": digest,
                        },
                    }
                )
                records.append(
                    {
                        "kind": self.kind,
                        "id": data_dir,
                        "part": path,
                        "detail": {
                            "format": _FORMAT,
                            "sha256": digest,
                            "bytes": len(content),
                            "tables": json.dumps(
                                proof["tables"],
                                separators=(",", ":"),
                                ensure_ascii=False,
                            ),
                            "postgresVersion": proof["postgresVersion"],
                        },
                    }
                )
        return {"parts": parts, "records": records}

    def _read_record(
        self, content: bytes, record: ProjectExternalStateRecord
    ) -> dict[str, str]:
        detail = record.get("detail", {})
        digest, size, counts = (
            detail.get("sha256"),
            detail.get("bytes"),
            detail.get("tables"),
        )
        if (
            detail.get("format") != _FORMAT
            or not isinstance(digest, str)
            or not _SHA256.fullmatch(digest)
            or type(size) is not int
            or not isinstance(counts, str)
        ):
            raise ValueError(
                "The PGlite archive record has malformed format or verification fields."
            )
        if size != len(content) or not compare_digest(
            sha256(content).hexdigest(), digest
        ):
            raise ValueError(
                "The archived PGlite database checksum or byte size differs from its record."
            )
        try:
            return _tables(json.loads(counts))
        except (ValueError, RecursionError):
            raise ValueError(
                "The PGlite archive record has unreadable table counts."
            ) from None

    @staticmethod
    def _empty_destination(path: Path) -> None:
        if path.is_symlink() or (
            path.exists() and (not path.is_dir() or any(path.iterdir()))
        ):
            raise ValueError(
                "PGlite archives must restore into an empty or absent data directory."
            )

    async def restore(self, request: ProjectExternalStateRestoreInput) -> None:
        declared = set(await self._declared(request["projectId"]))
        seen: set[str] = set()
        with TemporaryDirectory(prefix="molecule-pglite-restore-") as staging:
            plans = []
            for index, record in enumerate(request["records"]):
                data_dir = record["id"]
                if (
                    record["kind"] != self.kind
                    or data_dir not in declared
                    or data_dir in seen
                ):
                    raise ValueError(
                        "The PGlite archive has an unexpected or duplicate destination."
                    )
                seen.add(data_dir)
                part = record.get("part")
                if data_dir == _MEMORY:
                    if part or record.get("detail", {}).get("durable") is not False:
                        raise ValueError(
                            "The in-memory PGlite record cannot include archived data."
                        )
                    continue
                if not part:
                    raise ValueError(
                        "The PGlite archive record has no data directory part."
                    )
                target = Path(data_dir)
                self._empty_destination(target)
                source = Path(request["partPath"](part))
                if (
                    not source.is_absolute()
                    or not source.is_file()
                    or source.stat().st_size > self._maximum + 1024 * 1024
                ):
                    raise ValueError(
                        "The PGlite part resolver must name an absolute file within the byte limit."
                    )
                content = await asyncio.to_thread(source.read_bytes)
                counts = self._read_record(content, record)
                tar = Path(staging, f"{index}.tar").resolve()
                await self._inflate_to(content, tar)
                plans.append((target, tar, counts))
            for target, tar, counts in plans:
                target.parent.mkdir(parents=True, exist_ok=True)
                with TemporaryDirectory(
                    prefix=".pglite-restore-", dir=target.parent
                ) as target_stage:
                    restored = Path(target_stage, "database")
                    report = await self._tool("load", str(restored), tar)
                    if report["tables"] != counts:
                        raise ValueError(
                            "The restored PGlite database table and sequence counts do not match."
                        )
                    self._empty_destination(target)
                    restored.replace(target)
