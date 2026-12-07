"""Encrypt managed wearable account credentials and one-time PKCE verifiers."""

import json
from dataclasses import asdict
from hashlib import sha256
from time import time_ns

from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.database import Database, Row
from molecule_api.encryption import EncryptionProvider
from molecule_api.wearable import UserConnection

_TABLE = "molecule_wearable_secrets"
_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS {_TABLE} (
    id VARCHAR(64) PRIMARY KEY,
    payload TEXT NOT NULL,
    expires_at BIGINT
)
"""
_VERIFIER_TTL_MS = 600_000


def _id(*parts: str) -> str:
    return sha256(
        json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


class DatabaseWearableStore:
    def __init__(
        self, database: Database, *, encryption: EncryptionProvider | None = None
    ) -> None:
        self._database = database
        self._cipher = encryption if encryption is not None else AesEncryption()

    async def migrate(self) -> None:
        await self._database.migrate((_SCHEMA,))

    async def _read(self, key: str) -> Row | None:
        result = await self._database.query(
            f"SELECT payload, expires_at FROM {_TABLE} WHERE id = $1", (key,)
        )
        return result.rows[0] if result.rows else None

    async def _write(self, key: str, value: str, expires: int | None = None) -> None:
        payload = await self._cipher.encrypt(value, context=f"wearable:{key}")
        update = (
            "ON DUPLICATE KEY UPDATE payload = VALUES(payload), expires_at = VALUES(expires_at)"
            if getattr(self._database, "provider", "") == "mysql"
            else "ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at"
        )
        await self._database.query(
            f"INSERT INTO {_TABLE} (id, payload, expires_at) VALUES ($1, $2, $3) {update}",
            (key, payload, expires),
        )

    async def read(self, user_id: str, provider_name: str) -> UserConnection | None:
        key = _id("connection", provider_name, user_id)
        if (record := await self._read(key)) is None:
            return None
        decrypted = await self._cipher.decrypt(
            str(record["payload"]), context=f"wearable:{key}"
        )
        values = json.loads(decrypted)
        if values.get("scopes") is not None:
            values["scopes"] = tuple(values["scopes"])
        return UserConnection(**values)

    async def write(self, provider_name: str, connection: UserConnection) -> None:
        key = _id("connection", provider_name, connection.userId)
        await self._write(
            key,
            json.dumps(asdict(connection), ensure_ascii=False, separators=(",", ":")),
        )

    async def remove(self, user_id: str, provider_name: str) -> None:
        await self._database.query(
            f"DELETE FROM {_TABLE} WHERE id = $1",
            (_id("connection", provider_name, user_id),),
        )

    async def put(self, state: str, verifier: str) -> None:
        now = time_ns() // 1_000_000
        await self._database.query(
            f"DELETE FROM {_TABLE} WHERE expires_at <= $1", (now,)
        )
        await self._write(
            _id("fitbit-verifier", state), verifier, now + _VERIFIER_TTL_MS
        )

    async def take(self, key: str) -> str | None:
        key = _id("fitbit-verifier", key)
        if (record := await self._read(key)) is None:
            return None
        consumed = await self._database.query(
            f"DELETE FROM {_TABLE} WHERE id = $1 AND payload = $2",
            (key, record["payload"]),
        )
        if (
            consumed.row_count != 1
            or int(record["expires_at"]) <= time_ns() // 1_000_000
        ):
            return None
        return await self._cipher.decrypt(
            str(record["payload"]), context=f"wearable:{key}"
        )
