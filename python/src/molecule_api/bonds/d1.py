"""Cloudflare D1 queries through a Workers binding or the hosted query API."""

import json
import os
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Protocol

from molecule_api.bonds.account_http import AccountHttp, object_data, path_segment
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.bonds.sqlite import convert_placeholders
from molecule_api.database import Connection, Field, QueryResult, Values


class D1PreparedStatement(Protocol):
    def bind(self, *values: object) -> "D1PreparedStatement": ...
    async def all(self) -> object: ...


class D1Binding(Protocol):
    def prepare(self, sql: str) -> D1PreparedStatement: ...


def _wire_value(value: object) -> object:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=value.tzinfo or UTC)
            .astimezone(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"))
    if isinstance(value, (bytes, bytearray, memoryview)):
        return list(bytes(value))
    return value


def _mapping(value: object) -> Mapping[str, object]:
    if isinstance(value, Mapping):
        return value
    convert = getattr(value, "to_py", None)
    return object_data(convert()) if callable(convert) else {}


def _result(data: Mapping[str, object]) -> QueryResult:
    if data.get("success") is False:
        raise VendorError("UPSTREAM_ERROR", "D1 could not execute the statement.")
    records = data.get("results")
    rows = (
        [dict(row) for row in records if isinstance(row, Mapping)]
        if isinstance(records, list)
        else []
    )
    columns = tuple(Field(name) for name in rows[0]) if rows else ()
    changes = object_data(data.get("meta")).get("changes")
    return QueryResult(
        rows, len(rows) or (changes if type(changes) is int else 0), columns
    )


class D1Pool:
    """Provide stateless D1 leases while preserving its transaction limits."""

    provider = "d1"

    def __init__(
        self,
        binding: D1Binding | None = None,
        *,
        account_id: str | None = None,
        database_id: str | None = None,
        api_token: str | None = None,
        base_url: str | None = None,
        schema_prepared: bool | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        if binding is not None and not callable(getattr(binding, "prepare", None)):
            raise TypeError("D1 requires a binding with a prepare method")
        self._binding = binding
        self._account = account_id
        self._database = database_id
        self._token = api_token
        self._schema_prepared = schema_prepared
        self._http = (
            AccountHttp(
                base_url
                or os.getenv("D1_BASE_URL")
                or "https://api.cloudflare.com/client/v4",
                timeout_ms,
                "D1",
            )
            if binding is None
            else None
        )

    def _credentials(self) -> tuple[str, str, str]:
        account = (
            self._account if self._account is not None else os.getenv("D1_ACCOUNT_ID")
        )
        database = (
            self._database
            if self._database is not None
            else os.getenv("D1_DATABASE_ID")
        )
        token = self._token if self._token is not None else os.getenv("D1_API_TOKEN")
        if not account or not database or not token:
            raise VendorError(
                "MISSING_API_KEY",
                "Provide a Workers D1 binding or configure D1_ACCOUNT_ID, D1_DATABASE_ID, and D1_API_TOKEN.",
            )
        return account, database, token

    async def open(self) -> None:
        if self._binding is None:
            self._credentials()

    async def close(self) -> None:
        if self._http is not None:
            await self._http.close()

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[Connection]:
        yield self

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[Connection]:
        # The ASGI Database protocol requires this method. D1 does not provide a
        # transaction whose later statements can depend on earlier query results.
        raise NotImplementedError(
            "D1 has no interactive transactions. Use an atomic batch in the Workers binding."
        )
        yield self  # pragma: no cover - the context fails before issuing a query.

    async def migrate(self, scripts: Sequence[str]) -> None:
        configured = (
            self._schema_prepared
            if self._schema_prepared is not None
            else os.getenv("D1_SCHEMA_PREPARED") == "1"
        )
        if scripts and not configured:
            raise NotImplementedError(
                "Apply D1 schema with Wrangler before startup and set D1_SCHEMA_PREPARED=1."
            )

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        sql, params = convert_placeholders(text, values)
        bound = [_wire_value(value) for value in params]
        if self._binding is not None:
            prepared = self._binding.prepare(sql).bind(*bound)
            return _result(_mapping(await prepared.all()))
        account, database, token = self._credentials()
        if self._http is None:
            raise RuntimeError("D1 REST transport was not initialized")
        path = f"/accounts/{path_segment(account)}/d1/database/{path_segment(database)}/query"
        data = await self._http.json(
            "POST",
            path,
            {"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            encode_payload({"sql": sql, "params": bound}),
        )
        rows = data.get("result")
        if (
            data.get("success") is not True
            or not isinstance(rows, list)
            or len(rows) != 1
            or not isinstance(rows[0], Mapping)
        ):
            raise VendorError(
                "UPSTREAM_ERROR", "D1 returned an invalid single-statement result."
            )
        return _result(rows[0])
