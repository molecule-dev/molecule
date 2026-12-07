"""Run PGlite on a private Unix socket and use its native PostgreSQL protocol."""

import asyncio
import fcntl
import json
import os
import shutil
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager, suppress
from importlib.resources import as_file, files
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import BinaryIO
from uuid import UUID

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.database import Field, QueryResult, Row, Values

_SOCKET_PORT = 5432
_START_TIMEOUT = 25


class _PGliteConnection(DriverConnection):
    def __init__(self, driver: psycopg.AsyncConnection) -> None:
        self._driver = driver

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        parameters = tuple(
            Jsonb(value) if isinstance(value, (dict, list)) else value
            for value in values
        )
        async with psycopg.AsyncRawCursor(self._driver, row_factory=dict_row) as cursor:
            await cursor.execute(text, parameters or None)
            fields = tuple(
                Field(column.name, column.type_code)
                for column in cursor.description or ()
            )
            result = await cursor.fetchall() if fields else []
            rows: list[Row] = [
                {
                    field: str(value) if isinstance(value, UUID) else value
                    for field, value in row.items()
                }
                for row in result
            ]
            return QueryResult(
                rows, cursor.rowcount if cursor.rowcount >= 0 else None, fields
            )

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[None]:
        async with self._driver.transaction():
            yield

    async def migrate(self, scripts: Sequence[str]) -> None:
        for script in scripts:
            await self._driver.execute(script)


class PGlitePool(SqlPool):
    """Access the embedded PostgreSQL instance without exposing a TCP listener."""

    provider = "pglite"

    def __init__(
        self,
        data_dir: str | None = None,
        *,
        node_packages: str | None = None,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(on_failure)
        self._data_dir = data_dir
        self._packages = node_packages
        self._lifecycle = asyncio.Lock()
        self._server: asyncio.subprocess.Process | None = None
        self._socket_dir: TemporaryDirectory[str] | None = None
        self._directory_lock: BinaryIO | None = None
        self._connection: psycopg.AsyncConnection | None = None
        self._lease = asyncio.Lock()

    def _storage(self) -> str:
        storage = (
            self._data_dir
            if self._data_dir is not None
            else os.getenv("PGLITE_DATA_DIR", "./data/pglite")
        )
        if storage == "memory://":
            return storage
        if not storage or "://" in storage:
            raise ValueError("PGlite requires a filesystem directory or memory://")
        path = Path(storage).expanduser().resolve()
        path.mkdir(parents=True, exist_ok=True)
        lock = (path / ".molecule-pglite.lock").open("a+b")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.close()
            raise RuntimeError(
                "Another Molecule PGlite instance is using the data directory"
            ) from None
        self._directory_lock = lock
        return str(path)

    async def open(self) -> None:
        async with self._lifecycle:
            if self._server is not None and self._server.returncode is None:
                return
            if self._server is not None:
                try:
                    await self._close_connection()
                finally:
                    await self._stop()
            node = shutil.which("node")
            if node is None:
                raise RuntimeError(
                    "PGlite requires Node.js and the PGlite socket package"
                )
            packages = self.node_packages
            try:
                storage = self._storage()
                self._socket_dir = TemporaryDirectory(prefix="mol-pg-")
                socket_dir = self._socket_dir.name
                socket_path = str(Path(socket_dir) / f".s.PGSQL.{_SOCKET_PORT}")
                server_script = files("molecule_api.bonds").joinpath(
                    "pglite_server.mjs"
                )
                with as_file(server_script) as program:
                    self._server = await asyncio.create_subprocess_exec(
                        node,
                        str(program),
                        socket_path,
                        storage,
                        packages,
                        stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.DEVNULL,
                        env={"PATH": os.environ.get("PATH", os.defpath), "TZ": "UTC"},
                        limit=1024 * 1024,
                    )
                    if (
                        self._server.stdout is None
                        or await asyncio.wait_for(
                            self._server.stdout.readline(), _START_TIMEOUT
                        )
                        != b"ready\n"
                    ):
                        raise RuntimeError(
                            "PGlite could not start. Verify the installed PGlite and socket packages."
                        )
                self._connection = await asyncio.wait_for(
                    psycopg.AsyncConnection.connect(
                        host=socket_dir,
                        port=_SOCKET_PORT,
                        user="postgres",
                        dbname="postgres",
                        sslmode="disable",
                        autocommit=True,
                        prepare_threshold=None,
                    ),
                    _START_TIMEOUT,
                )
            except BaseException:
                await self._stop()
                raise

    async def _stop(self) -> None:
        server, self._server = self._server, None
        try:
            if server is not None and server.returncode is None:
                if server.stdin is not None:
                    server.stdin.close()
                try:
                    await asyncio.wait_for(server.wait(), timeout=5)
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        server.kill()
                    await server.wait()
        finally:
            if self._socket_dir is not None:
                self._socket_dir.cleanup()
                self._socket_dir = None
            if self._directory_lock is not None:
                self._directory_lock.close()
                self._directory_lock = None

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        if self._transaction.get() is not None:
            raise RuntimeError(
                "Use the active PGlite transaction instead of leasing another connection"
            )
        await asyncio.wait_for(self._lease.acquire(), timeout=10)
        try:
            if self._connection is None or self._connection.closed:
                raise RuntimeError("The PGlite connection is closed")
            yield _PGliteConnection(self._connection)
        finally:
            self._lease.release()

    async def _close_connection(self) -> None:
        async with self._lease:
            if self._connection is not None:
                connection, self._connection = self._connection, None
                await connection.close()

    @property
    def active_data_directory(self) -> Path | None:
        lock = self._directory_lock
        return Path(lock.name).parent if lock is not None else None

    @property
    def node_packages(self) -> str:
        return self._packages or os.getenv("PGLITE_NODE_PACKAGES") or os.getcwd()

    async def capture_data_directory(self, destination: Path, timeout: float) -> object:
        if self._transaction.get() is not None:
            raise RuntimeError(
                "Finish the PGlite transaction before taking an archive."
            )
        async with self._lifecycle:
            async with asyncio.timeout(timeout):
                await self._lease.acquire()
            try:
                server = self._server
                if (
                    server is None
                    or server.returncode is not None
                    or server.stdin is None
                    or server.stdout is None
                ):
                    raise RuntimeError(
                        "The PGlite process is unavailable for archive capture."
                    )
                writer, reader = server.stdin, server.stdout

                async def request() -> bytes:
                    try:
                        async with asyncio.timeout(timeout):
                            message = json.dumps(
                                {"action": "archive", "destination": str(destination)}
                            )
                            writer.write(message.encode() + b"\n")
                            await writer.drain()
                            return await reader.readline()
                    except TimeoutError:
                        connection, self._connection = self._connection, None
                        try:
                            if connection is not None:
                                await connection.close()
                        finally:
                            await self._stop()
                        raise RuntimeError(
                            "PGlite archive capture timed out."
                        ) from None

                task = asyncio.create_task(request())
                try:
                    response = await asyncio.shield(task)
                except asyncio.CancelledError:
                    with suppress(Exception):
                        await task
                    raise
                try:
                    result = json.loads(response)
                except (ValueError, UnicodeError):
                    raise RuntimeError(
                        "PGlite returned an invalid archive response."
                    ) from None
                if not isinstance(result, dict) or "error" in result:
                    raise RuntimeError("PGlite could not capture its data directory.")
                return result
            finally:
                self._lease.release()

    async def close(self) -> None:
        async with self._lifecycle:
            try:
                await self._close_connection()
            finally:
                await self._stop()
