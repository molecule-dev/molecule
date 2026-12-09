"""Persist and evaluate feature flags through the active database bond."""

import json
from collections.abc import Sequence
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.database import Database, DataStore, Row, identifier
from molecule_api.feature_flags import (
    FeatureFlag,
    FeatureFlagUpdate,
    FlagContext,
    FlagRule,
)

_UNDEFINED = object()


def _strict_equal(actual: object, expected: object) -> bool:
    if type(actual) in (int, float) and type(expected) in (int, float):
        return actual == expected
    if isinstance(actual, (dict, list)) or isinstance(expected, (dict, list)):
        return actual is expected
    return type(actual) is type(expected) and actual == expected


def _matches(rule: FlagRule, context: FlagContext) -> bool:
    actual = context.get("attributes", {}).get(rule["attribute"], _UNDEFINED)
    expected = rule["value"]
    match rule["operator"]:
        case "eq":
            return _strict_equal(actual, expected)
        case "neq":
            return not _strict_equal(actual, expected)
        case "in" | "notIn":
            return isinstance(expected, list) and (
                any(_strict_equal(actual, item) for item in expected)
                == (rule["operator"] == "in")
            )
        case "gt" | "lt":
            if not isinstance(actual, (int, float)) or isinstance(actual, bool):
                return False
            if not isinstance(expected, (int, float)) or isinstance(expected, bool):
                return False
            return actual > expected if rule["operator"] == "gt" else actual < expected
        case _:
            return False


def _bucket(user_id: str, name: str) -> int:
    # Match the TypeScript int32 hash over UTF-16 code units, including astral characters.
    code = f"{user_id}:{name}".encode("utf-16-le", errors="surrogatepass")
    signed_hash = 0
    for offset in range(0, len(code), 2):
        unit = code[offset] | (code[offset + 1] << 8)
        signed_hash = (signed_hash * 31 + unit) & 0xFFFFFFFF
    if signed_hash >= 0x80000000:
        signed_hash -= 0x100000000
    return abs(signed_hash) % 100


def _enabled(flag: FeatureFlag, context: FlagContext | None) -> bool:
    if not flag["enabled"]:
        return False
    if context is not None and not all(
        _matches(rule, context) for rule in flag.get("rules", ())
    ):
        return False
    user_id = context.get("userId") if context is not None else None
    percentage = flag.get("percentage")
    if user_id and percentage is not None:
        return _bucket(user_id, flag["name"]) < percentage
    return True


def _flag(row: Row) -> FeatureFlag:
    flag = FeatureFlag(
        name=row["name"],
        enabled=bool(row["enabled"]),
        createdAt=_timestamp(row["created_at"]),
        updatedAt=_timestamp(row["updated_at"]),
    )
    if row["description"] is not None:
        flag["description"] = row["description"]
    if row["percentage"] is not None:
        flag["percentage"] = row["percentage"]
    if row["rules"] is not None:
        flag["rules"] = json.loads(row["rules"])
    return flag


def _timestamp(value: str | datetime) -> datetime:
    return datetime.fromisoformat(value) if isinstance(value, str) else value


class DatabaseFeatureFlags:
    """Use a pre-existing feature flag table in SQLite or PostgreSQL."""

    def __init__(self, database: Database, table_name: str = "feature_flags") -> None:
        self.store = DataStore(database)
        self.table_name = table_name
        self.table = identifier(table_name)
        self.migration: str | None = None

    @classmethod
    def for_application(cls, database: Database) -> "DatabaseFeatureFlags":
        """Provision the provider beside the independently scoped feature flag resource."""
        instance = cls(database, "molecule_feature_flags")
        instance.migration = "molecule_feature_flags.sql"
        return instance

    async def is_enabled(self, name: str, context: FlagContext | None = None) -> bool:
        flag = await self.get_flag(name)
        return flag is not None and _enabled(flag, context)

    async def get_flag(self, name: str) -> FeatureFlag | None:
        row = await self.store.find_one(self.table_name, name=name)
        return _flag(row) if row is not None else None

    async def set_flag(self, flag: FeatureFlagUpdate) -> FeatureFlag:
        now = datetime.now(UTC)
        rules = flag.get("rules")
        result = await self.store.database.query(
            f"""
            INSERT INTO {self.table}
                (id, name, enabled, description, rules, percentage, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
            ON CONFLICT (name) DO UPDATE SET
                enabled = excluded.enabled, description = excluded.description,
                rules = excluded.rules, percentage = excluded.percentage,
                updated_at = excluded.updated_at
            RETURNING *
            """,
            (
                str(uuid4()),
                flag["name"],
                flag["enabled"],
                flag.get("description"),
                json.dumps(rules, separators=(",", ":")) if rules is not None else None,
                flag.get("percentage"),
                now,
            ),
        )
        return _flag(result.rows[0])

    async def get_all_flags(self) -> list[FeatureFlag]:
        rows = await self.store.find_many(self.table_name, order_by="name", limit=None)
        return [_flag(row) for row in rows]

    async def delete_flag(self, name: str) -> None:
        if not await self.store.delete(self.table_name, name=name):
            raise LookupError(f"Feature flag not found: {name}")

    async def evaluate_for_user(
        self, user_id: str, flags: Sequence[str] | None = None
    ) -> dict[str, bool]:
        if flags:
            parameters = ", ".join(f"${index}" for index in range(1, len(flags) + 1))
            result = await self.store.database.query(
                f"SELECT * FROM {self.table} WHERE name IN ({parameters})", flags
            )
            selected = [_flag(row) for row in result.rows]
        else:
            selected = await self.get_all_flags()
        return {flag["name"]: _enabled(flag, {"userId": user_id}) for flag in selected}
