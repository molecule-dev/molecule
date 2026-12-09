"""Cloudflare D1 project database snapshots using Wrangler's export and restore commands."""

import asyncio
import inspect
import os
from collections.abc import Sequence
from pathlib import Path
from stat import S_ISREG
from tempfile import TemporaryDirectory
from typing import Self
from urllib.parse import quote

from molecule_api.bonds.archive_database_config import (
    DatabaseEntries,
    database_entries_from_environment,
)
from molecule_api.bonds.archive_remote_databases import _tool
from molecule_api.project_archive import (
    ArchivePart,
    ProjectExternalStateCapture,
    ProjectExternalStateCaptureInput,
    ProjectExternalStateRecord,
    ProjectExternalStateRestoreInput,
)


def _read_export(path: Path) -> bytes:
    try:
        flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(path, flags), "rb") as source:
            status = os.fstat(source.fileno())
            if not S_ISREG(status.st_mode):
                raise ValueError("Wrangler did not produce the D1 SQL export.")
            data = source.read()
    except OSError:
        raise ValueError("Wrangler did not produce the D1 SQL export.") from None
    if not data:
        raise ValueError("Wrangler produced an empty D1 SQL export.")
    if len(data) != status.st_size:
        raise ValueError("The D1 SQL export size changed during capture.")
    return data


class D1ExternalState:
    kind = "d1"

    def __init__(
        self,
        database_names: DatabaseEntries,
        *,
        wrangler_path: str = "wrangler",
        wrangler_args: Sequence[str] = (),
        remote: bool = True,
        timeout_seconds: float = 1800,
    ) -> None:
        self._database_names = database_names
        self._wrangler = wrangler_path
        self._args = ("--remote" if remote else "--local", *wrangler_args)
        self._timeout = timeout_seconds

    @classmethod
    def from_environment(cls) -> Self:
        path = os.getenv("MOLECULE_ARCHIVE_D1_WRANGLER_CONFIG")
        return cls(
            database_entries_from_environment(cls.kind),
            wrangler_path=os.getenv("MOLECULE_ARCHIVE_D1_WRANGLER_PATH") or "wrangler",
            wrangler_args=("--config", path) if path else (),
        )

    async def _names(self, project_id: str) -> list[str]:
        names = self._database_names(project_id)
        if inspect.isawaitable(names):
            names = await names
        if not isinstance(names, (list, tuple)) or any(
            not isinstance(name, str)
            or not name
            or name.startswith("-")
            or any(ord(char) < 32 for char in name)
            for name in names
        ):
            raise ValueError(
                "database_names must return a list or tuple of valid D1 database names."
            )
        if len(set(names)) != len(names):
            raise ValueError("database_names returned a duplicate D1 database name.")
        return list(names)

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture:
        names = await self._names(request["projectId"])
        parts: list[ArchivePart] = []
        records: list[ProjectExternalStateRecord] = []
        with TemporaryDirectory(dir=request["workDir"]) as scratch:
            for name in names:
                encoded = quote(name, safe="!~*'()")
                output = Path(scratch).resolve() / (encoded + ".sql")
                await _tool(
                    self._wrangler,
                    ("d1", "export", name, *self._args, "--output", str(output)),
                    {},
                    self._timeout,
                )
                data = await asyncio.to_thread(_read_export, output)
                path = f"database/d1/{encoded}.sql"
                parts.append(
                    {
                        "path": path,
                        "content": data,
                        "kind": "database",
                        "meta": {"engine": self.kind, "source": name},
                    }
                )
                records.append({"kind": self.kind, "id": name, "part": path})
        return {"parts": parts, "records": records}

    async def restore(self, request: ProjectExternalStateRestoreInput) -> None:
        names = set(await self._names(request["projectId"]))
        destinations: dict[str, Path] = {}
        for record in request["records"]:
            name, part = record["id"], record.get("part")
            if record["kind"] != self.kind or name not in names or name in destinations:
                raise ValueError(
                    "The archived D1 database has an unexpected or duplicate destination."
                )
            if not part:
                raise ValueError("The archived D1 database has no SQL export part.")
            path = Path(request["partPath"](part))
            if not path.is_absolute() or path.is_symlink() or not path.is_file():
                raise ValueError(
                    "The D1 part resolver must name an absolute file path."
                )
            destinations[name] = path
        for name, path in destinations.items():
            await _tool(
                self._wrangler,
                ("d1", "execute", name, *self._args, "--file", str(path)),
                {},
                self._timeout,
            )
