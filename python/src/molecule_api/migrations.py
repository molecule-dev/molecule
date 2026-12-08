"""Apply named SQL migrations while preserving the database's migration history."""

import asyncio
import logging
import os
import re
import sqlite3
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime
from functools import partial
from pathlib import Path

from molecule_api.database import Database, DataStore

MIGRATION_LEDGER = "_molecule_migrations"
_LEDGER_LOCK = "molecule-schema-migrations"
_LOG = logging.getLogger(__name__)
_DUPLICATE_POSTGRES_DDL = {"42P07", "42710", "42701"}
_DUPLICATE_PGLITE_DDL = _DUPLICATE_POSTGRES_DDL | {"42P06", "42P04", "42723"}


async def _prepare_ledger(store: DataStore, provider: str) -> bool:
    async with store.transaction():
        await store.lock_key(_LEDGER_LOCK)
        tables = await store.database.query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            if provider == "sqlite"
            else "SELECT table_name AS name FROM information_schema.tables "
            "WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"
        )
        await store.database.query(
            f'CREATE TABLE IF NOT EXISTS "{MIGRATION_LEDGER}" '
            '("file" TEXT PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "namespace" TEXT)'
        )
        if provider == "sqlite":
            columns = await store.database.query(
                "SELECT name FROM pragma_table_info($1) WHERE name = 'namespace'",
                (MIGRATION_LEDGER,),
            )
        else:
            columns = await store.database.query(
                "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() "
                "AND table_name = $1 AND column_name = 'namespace'",
                (MIGRATION_LEDGER,),
            )
        if not columns.rows:
            await store.database.query(
                f'ALTER TABLE "{MIGRATION_LEDGER}" ADD COLUMN "namespace" TEXT'
            )
        return bool(tables.rows) and all(
            row["name"] != MIGRATION_LEDGER for row in tables.rows
        )


async def _apply_recorded(
    store: DataStore,
    filename: str,
    namespace: str,
    source: str,
    legacy_directories: tuple[Path, ...] | None,
    adopting: bool,
    reconcile: Callable[[], Awaitable[None]] | None,
    provider: str,
) -> None:
    identity = f"{namespace}/{filename}" if namespace else filename
    async with store.transaction():
        await store.lock_key(_LEDGER_LOCK)
        rows = await store.database.query(
            f'SELECT "file", "namespace" FROM "{MIGRATION_LEDGER}" '
            'WHERE "file" = $1 OR ("file" = $2 AND "namespace" IS NULL)',
            (identity, filename),
        )
        applied = {row["file"]: row["namespace"] for row in rows.rows}
        if identity in applied and (
            identity != filename
            or applied[identity] is not None
            or legacy_directories is None
        ):
            if reconcile is not None:
                await reconcile()
            return
        if filename in applied and applied[filename] is None:
            if legacy_directories is None or await asyncio.to_thread(
                lambda: any((root / filename).is_file() for root in legacy_directories)
            ):
                raise ValueError(
                    f"Ambiguous legacy migration {filename!r}. "
                    "The recorded source directory must be resolved before applying its SQL."
                )
            await store.database.query(
                f'UPDATE "{MIGRATION_LEDGER}" SET "file" = $1, "namespace" = $2 WHERE "file" = $3',
                (identity, namespace, filename),
            )
        else:
            record = True
            try:
                await store.database.migrate([source])
            except Exception as error:
                if not _is_duplicate_ddl(error, provider) or (
                    not adopting and reconcile is None
                ):
                    raise
                record = adopting
                if adopting:
                    _LOG.warning(
                        "Recording migration %s from the existing database", filename
                    )
                else:
                    _LOG.warning(
                        "Skipping an already existing object during migration %s",
                        filename,
                    )
            if record:
                await store.database.query(
                    f'INSERT INTO "{MIGRATION_LEDGER}" ("file", "applied_at", "namespace") VALUES ($1, $2, $3)',
                    (identity, datetime.now(UTC), namespace),
                )
        if reconcile is not None:
            await reconcile()


def _is_duplicate_ddl(error: Exception, provider: str) -> bool:
    state = getattr(error, "sqlstate", None)
    if provider == "pglite":
        if state == "42P16":
            return bool(re.match(r"multiple primary keys for table ", str(error), re.I))
        if state is not None:
            return state in _DUPLICATE_PGLITE_DDL
    return (
        state in _DUPLICATE_POSTGRES_DDL
        or isinstance(error, sqlite3.OperationalError)
        and (
            "already exists" in str(error).lower()
            or str(error).lower().startswith("duplicate column name:")
        )
    )


def create_migrator(
    database: Database,
    directory: str | Path,
    *extra_directories: str | Path,
    namespace: str | None = None,
    legacy_directories: Sequence[str | Path] | None = None,
) -> Callable[[], Awaitable[None]]:
    """Apply ordered SQL directories with optional evidence for legacy filenames."""
    primary = Path(directory)
    extra = tuple(map(Path, extra_directories))
    legacy = (
        None if legacy_directories is None else tuple(map(Path, legacy_directories))
    )

    async def migrate() -> None:
        await getattr(database, "open_for_migrations", database.open)()
        if getattr(database, "provider", "") == "mysql" and callable(
            migrate_files := getattr(database, "migrate_files", None)
        ):
            roots = ((primary, namespace or ""), *(
                (root, os.path.relpath(root, primary.parent)) for root in extra
            ))
            await migrate_files(roots)
            return
        store = DataStore(database)
        provider = getattr(database, "provider", "")
        recorded = provider in {"sqlite", "postgresql", "pglite"}
        prepared = False
        adopting = False
        owners: dict[str, Path] = {}
        failures: list[Exception] = []
        for root in (primary, *extra):
            try:
                files = await asyncio.to_thread(list, root.iterdir())
            except FileNotFoundError:
                continue
            prefix = (
                namespace if root == primary else os.path.relpath(root, primary.parent)
            )
            for file in sorted(files):
                if file.suffix != ".sql" or not file.is_file():
                    continue
                if recorded and not prepared:
                    adopting = await _prepare_ledger(store, provider)
                    prepared = True
                source = await asyncio.to_thread(file.read_text, encoding="utf-8")
                reconcile = None
                if provider == "sqlite":
                    from molecule_api.bonds.sqlite_schema import (
                        owned_columns,
                        reconcile_columns,
                    )

                    if tables := owned_columns(file, source, owners):
                        reconcile = partial(
                            reconcile_columns, database, file.name, tables
                        )
                try:
                    if recorded:
                        await _apply_recorded(
                            store,
                            file.name,
                            prefix or "",
                            source,
                            legacy,
                            adopting,
                            reconcile,
                            provider,
                        )
                    else:
                        await database.migrate([source])
                except Exception as error:
                    if _is_duplicate_ddl(error, provider):
                        _LOG.warning(
                            "Skipping an already existing object during migration %s",
                            file.name,
                        )
                    elif provider == "pglite":
                        failures.append(
                            RuntimeError(f"Migration {file.name} failed ({type(error).__name__}).")
                        )
                    else:
                        raise
        if failures:
            raise ExceptionGroup("PGlite migration files failed", failures)

    return migrate
