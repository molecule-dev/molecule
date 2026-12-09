"""Host-independent MotherDuck database exports backed by DuckDB Parquet."""

import asyncio
import inspect
import os
from collections.abc import Mapping, Sequence
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Protocol, Self
from urllib.parse import quote

import duckdb

from molecule_api.bonds.archive_artifact import validate_part_path
from molecule_api.bonds.archive_database_config import (
    DatabaseEntries,
    database_entries_from_environment,
)
from molecule_api.project_archive import (
    ArchivePart,
    ProjectExternalStateCapture,
    ProjectExternalStateCaptureInput,
    ProjectExternalStateRecord,
    ProjectExternalStateRestoreInput,
)
from molecule_api.secrets import SecretDefinition


class _Connection(Protocol):
    def execute(self, query: str) -> object: ...
    def close(self) -> None: ...


def _sql_path(path: Path) -> str:
    return "'" + str(path).replace("'", "''") + "'"


def _sql_identifier(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


class MotherDuckExternalState:
    kind = "motherduck"
    secret_definitions = (
        SecretDefinition(
            "MOTHERDUCK_TOKEN", "MotherDuck token used for project database backups."
        ),
    )

    def __init__(
        self,
        databases: DatabaseEntries,
        *,
        token: str | None = None,
        token_env: str = "MOTHERDUCK_TOKEN",
        config: Mapping[str, str] | None = None,
    ) -> None:
        self._databases = databases
        self._token = token
        self._token_env = token_env
        self._config = dict(config or {})

    @classmethod
    def from_environment(cls) -> Self:
        return cls(database_entries_from_environment(cls.kind))

    async def _names(self, project_id: str) -> list[str]:
        names = self._databases(project_id)
        if inspect.isawaitable(names):
            names = await names
        if not isinstance(names, (list, tuple)) or any(
            not isinstance(name, str) or not name for name in names
        ):
            raise ValueError(
                "databases must return a list or tuple of MotherDuck database names."
            )
        normalized = [
            name[3:] if name.lower().startswith("md:") else name for name in names
        ]
        if any(
            name in ("", ".", "..")
            or name != name.strip()
            or any(character in name for character in "\0:/\\?#")
            for name in normalized
        ):
            raise ValueError("Invalid MotherDuck database name.")
        if len(set(normalized)) != len(normalized):
            raise ValueError("The MotherDuck database list has duplicate names.")
        return normalized

    def _resolve_token(self) -> str:
        token = self._token or os.getenv(self._token_env)
        if not token:
            raise ValueError(
                f"Set {self._token_env} to access the MotherDuck archive databases."
            )
        return token

    def _connect(self, database: str, token: str) -> _Connection:
        return duckdb.connect(
            f"md:{database}", config={**self._config, "motherduck_token": token}
        )

    def _capture(
        self, names: Sequence[str], token: str, root: Path
    ) -> ProjectExternalStateCapture:
        parts: list[ArchivePart] = []
        records: list[ProjectExternalStateRecord] = []
        with TemporaryDirectory(dir=root) as staging:
            for index, database in enumerate(names):
                output = Path(staging).resolve() / str(index)
                try:
                    with closing(self._connect(database, token)) as connection:
                        connection.execute(
                            f"EXPORT DATABASE {_sql_path(output)} (FORMAT PARQUET)"
                        )
                except duckdb.Error:
                    raise RuntimeError(
                        "MotherDuck could not export a configured database."
                    ) from None
                files = []
                for path in output.rglob("*"):
                    if path.is_symlink():
                        raise ValueError(
                            "The MotherDuck export contains a symbolic link."
                        )
                    if path.is_file():
                        files.append(path.relative_to(output).as_posix())
                if not {"schema.sql", "load.sql"}.issubset(files):
                    raise ValueError(
                        "The MotherDuck export is missing its schema or load script."
                    )
                for filename in sorted(files):
                    validate_part_path(filename)
                    encoded = quote(database, safe="!~*'()")
                    artifact_path = f"database/motherduck/{encoded}/{filename}"
                    parts.append(
                        {
                            "path": artifact_path,
                            "content": (output / filename).read_bytes(),
                            "kind": "database",
                            "meta": {
                                "engine": self.kind,
                                "database": database,
                                "file": filename,
                            },
                        }
                    )
                    records.append(
                        {
                            "kind": self.kind,
                            "id": f"{database}:{filename}",
                            "part": artifact_path,
                            "detail": {"database": database},
                        }
                    )
        return {"parts": parts, "records": records}

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture:
        names = await self._names(request["projectId"])
        token = self._resolve_token()
        return await asyncio.to_thread(
            self._capture, names, token, Path(request["workDir"])
        )

    def _import(self, database: str, token: str, folder: Path) -> None:
        name = _sql_identifier(database)
        with closing(self._connect("", token)) as connection:
            connection.execute(f"CREATE DATABASE IF NOT EXISTS {name}")
            connection.execute(f"USE {name}")
            connection.execute(f"IMPORT DATABASE {_sql_path(folder)}")

    def _restore(
        self, names: set[str], token: str, request: ProjectExternalStateRestoreInput
    ) -> None:
        grouped: dict[str, dict[str, Path]] = {}
        for record in request["records"]:
            detail = record.get("detail", {}).get("database")
            if (
                record["kind"] != self.kind
                or not isinstance(detail, str)
                or detail not in names
                or not record["id"].startswith(f"{detail}:")
            ):
                raise ValueError(
                    "The archive has an unexpected MotherDuck database destination."
                )
            filename = record["id"].removeprefix(f"{detail}:")
            validate_part_path(filename)
            if not (part := record.get("part")):
                raise ValueError("The archive is missing its MotherDuck export part.")
            validate_part_path(part)
            source = Path(request["partPath"](part))
            if not source.is_absolute() or not source.is_file():
                raise ValueError(
                    "The MotherDuck part resolver must name an absolute file path."
                )
            target_files = grouped.setdefault(detail, {})
            if filename in target_files:
                raise ValueError("The MotherDuck restore contains a duplicate file.")
            target_files[filename] = source
        if any(
            not {"schema.sql", "load.sql"}.issubset(files) for files in grouped.values()
        ):
            raise ValueError(
                "The MotherDuck export is missing its schema or load script."
            )
        for database, files in grouped.items():
            with TemporaryDirectory(prefix="molecule-motherduck-") as staging:
                folder = Path(staging)
                for filename, source in files.items():
                    target = folder / filename
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(source.read_bytes())
                try:
                    self._import(database, token, folder)
                except duckdb.Error:
                    raise RuntimeError(
                        "MotherDuck could not import the archived database."
                    ) from None

    async def restore(self, request: ProjectExternalStateRestoreInput) -> None:
        names = set(await self._names(request["projectId"]))
        token = self._resolve_token()
        await asyncio.to_thread(self._restore, names, token, request)
