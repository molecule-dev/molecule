"""Apply named SQL migrations while preserving the database's migration history."""

import asyncio
import logging
import os
import sqlite3
from collections.abc import Awaitable, Callable
from pathlib import Path

from molecule_api.database import Database, DataStore

MIGRATION_LEDGER = "_molecule_migrations"
_LEDGER_LOCK = "molecule-schema-migrations"
_LOG = logging.getLogger(__name__)


async def _prepare_ledger(store: DataStore) -> None:
    async with store.transaction():
        await store.lock_key(_LEDGER_LOCK)
        await store.database.query(
            f'CREATE TABLE IF NOT EXISTS "{MIGRATION_LEDGER}" '
            '("file" TEXT PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)'
        )


async def _apply_recorded(store: DataStore, identity: str, source: str) -> None:
    async with store.transaction():
        await store.lock_key(_LEDGER_LOCK)
        applied = await store.database.query(
            f'SELECT 1 FROM "{MIGRATION_LEDGER}" WHERE "file" = $1', (identity,)
        )
        if not applied.rows:
            await store.database.migrate([source])
            await store.database.query(
                f'INSERT INTO "{MIGRATION_LEDGER}" ("file") VALUES ($1)', (identity,)
            )


def _is_duplicate_ddl(error: Exception) -> bool:
    return (
        getattr(error, "sqlstate", None) in {"42P07", "42710", "42701"}
        or isinstance(error, sqlite3.OperationalError)
        and "already exists" in str(error).lower()
    )


def create_migrator(
    database: Database,
    directory: str | Path,
    *extra_directories: str | Path,
    namespace: str | None = None,
) -> Callable[[], Awaitable[None]]:
    """Apply ordered SQL directories to the same pool the app will use."""
    primary = Path(directory)
    extra = tuple(map(Path, extra_directories))

    async def migrate() -> None:
        await database.open()
        store = DataStore(database)
        recorded = getattr(database, "provider", None) in {"sqlite", "postgresql"}
        prepared = False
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
                    await _prepare_ledger(store)
                    prepared = True
                source = await asyncio.to_thread(file.read_text, encoding="utf-8")
                try:
                    if recorded:
                        identity = f"{prefix}/{file.name}" if prefix else file.name
                        await _apply_recorded(store, identity, source)
                    else:
                        await database.migrate([source])
                except Exception as error:
                    if not _is_duplicate_ddl(error):
                        raise
                    _LOG.warning(
                        "Skipping an already existing object during migration %s",
                        file.name,
                    )

    return migrate
