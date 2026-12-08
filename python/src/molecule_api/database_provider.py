"""Application-scoped access to bonded SQL pools, stores, and migrators."""

from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AbstractAsyncContextManager
from contextvars import ContextVar
from pathlib import Path
from typing import Protocol, cast, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.database import (
    Connection,
    Database,
    DataStore,
    FindManyOptions,
    MutationResult,
    QueryResult,
    Row,
    Values,
    WhereCondition,
    normalize_find_many_options,
    validate_where_conditions,
)
from molecule_api.i18n import I18n

type MigrationRunner = Callable[[], Awaitable[None]]
_CALLBACKS: ContextVar[tuple[tuple[Database, Connection], ...]] = ContextVar(
    "database_callbacks", default=()
)


class MigrationFactory(Protocol):
    def __call__(
        self,
        directory: str | Path,
        *,
        namespace: str | None = None,
        legacy_directories: Sequence[str | Path] | None = None,
    ) -> MigrationRunner: ...


@runtime_checkable
class TransactionScope(Protocol):
    def get_active_transaction(self) -> Connection | None: ...


class Databases:
    """Resolve each database role through one application's bond registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds
        self._bonds.expect_bond("database")
        self._bonds.expect_bond("datastore")

    def set_pool(self, pool: Database) -> None:
        self._bonds.bond("database", pool)

    def get_pool(self) -> Database:
        try:
            return self._bonds.require("database", as_type=Database)
        except LookupError as error:
            raise LookupError(
                I18n(self._bonds).translate(
                    "database.error.noProvider",
                    default="Database pool not configured. Call set_pool() first.",
                )
            ) from error

    def has_pool(self) -> bool:
        return self._bonds.is_bonded("database")

    def set_store(self, store: DataStore) -> None:
        self._bonds.bond("datastore", store)

    def get_store(self) -> DataStore:
        try:
            return cast(DataStore, self._bonds.require("datastore"))
        except LookupError as error:
            raise LookupError(
                I18n(self._bonds).translate(
                    "database.error.storeNotConfigured",
                    default="DataStore not configured. Call set_store() first.",
                )
            ) from error

    def has_store(self) -> bool:
        return self._bonds.is_bonded("datastore")

    async def find_by_id(self, table: str, id: str | int) -> Row | None:
        return await self.get_store().find_by_id(table, id)

    async def find_one(self, table: str, where: Sequence[WhereCondition]) -> Row | None:
        validate_where_conditions(where)
        return await self.get_store().find_one(table, where)

    async def find_many(
        self, table: str, options: FindManyOptions | None = None
    ) -> list[Row]:
        query = normalize_find_many_options(options if options is not None else {})
        return await self.get_store().find_many(table, query)

    async def count(self, table: str, where: Sequence[WhereCondition] = ()) -> int:
        validate_where_conditions(where)
        return await self.get_store().count(table, where)

    async def create(self, table: str, data: Mapping[str, object]) -> MutationResult:
        created = await self.get_store().create(table, data)
        return (
            created
            if isinstance(created, MutationResult)
            else MutationResult(created, 1)
        )

    async def update_by_id(
        self, table: str, id: str | int, data: Mapping[str, object]
    ) -> MutationResult:
        return await self.get_store().update_by_id(table, id, data)

    async def update_many(
        self, table: str, where: Sequence[WhereCondition], data: Mapping[str, object]
    ) -> MutationResult:
        validate_where_conditions(where, required=True)
        return await self.get_store().update_many(table, where, data)

    async def delete_by_id(self, table: str, id: str | int) -> MutationResult:
        return await self.get_store().delete_by_id(table, id)

    async def delete_many(
        self, table: str, where: Sequence[WhereCondition]
    ) -> MutationResult:
        validate_where_conditions(where, required=True)
        return await self.get_store().delete_many(table, where)

    def set_migrator(self, factory: MigrationFactory) -> None:
        self._bonds.bond("database-migrator", factory)

    def get_migrator(self) -> MigrationFactory:
        try:
            return cast(MigrationFactory, self._bonds.require("database-migrator"))
        except LookupError as error:
            raise LookupError(
                "Database migrator not configured. Call set_migrator() first."
            ) from error

    def has_migrator(self) -> bool:
        return self._bonds.is_bonded("database-migrator")

    async def run_migrations(
        self,
        directory: str | Path,
        *,
        namespace: str | None = None,
        legacy_directories: Sequence[str | Path] | None = None,
    ) -> None:
        migrate = self.get_migrator()(
            directory, namespace=namespace, legacy_directories=legacy_directories
        )
        await migrate()

    async def query(self, query: str, values: Values = ()) -> QueryResult:
        transaction = self.get_active_transaction()
        if transaction is not None:
            return await transaction.query(query, values)
        return await self.get_pool().query(query, values)

    def connect(self) -> AbstractAsyncContextManager[Connection]:
        return self.get_pool().connect()

    async def end(self) -> None:
        await self.get_pool().close()

    def get_active_transaction(self) -> Connection | None:
        if not self.has_pool():
            return None
        pool = self.get_pool()
        if (
            isinstance(pool, TransactionScope)
            and (lease := pool.get_active_transaction()) is not None
        ):
            return lease
        return next(
            (lease for owner, lease in reversed(_CALLBACKS.get()) if owner is pool),
            None,
        )

    async def with_transaction[T](self, work: Callable[[], Awaitable[T]]) -> T:
        """Run a callback atomically, joining an existing transaction on this pool."""
        if self.get_active_transaction() is not None:
            return await work()
        pool = self.get_pool()
        async with pool.transaction() as lease:
            token = _CALLBACKS.set((*_CALLBACKS.get(), (pool, lease)))
            try:
                return await work()
            finally:
                _CALLBACKS.reset(token)
