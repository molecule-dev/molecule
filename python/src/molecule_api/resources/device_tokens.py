"""Issue, verify, revoke, and rotate scoped device credentials."""

import hmac
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from secrets import token_urlsafe
from uuid import uuid4

from molecule_api.database import DataStore, Row

DEFAULT_PREFIX = "dvt_"
PLAINTEXT_BYTES = 32
MASKED_TAIL_LENGTH = 4
_TABLE = "device_auth_tokens"


@dataclass(frozen=True, repr=False)
class IssuedDeviceToken:
    """The token record and the one-time plaintext delivery value."""

    token: Row
    plaintext: str


def generate_plaintext_token(prefix: str = DEFAULT_PREFIX) -> str:
    """Mint a random URL-safe device credential with the selected prefix."""
    return prefix + token_urlsafe(PLAINTEXT_BYTES)


def hash_plaintext_token(plaintext: str) -> str:
    """Derive the SHA-256 digest that is stored in the database."""
    return sha256(plaintext.encode()).hexdigest()


def mask_plaintext_token(plaintext: str, prefix: str | None = None) -> str:
    """Return the prefix and final four characters for safe display."""
    match = re.match(r"^([a-z]+(?:_[a-z]+)*_)", plaintext)
    inferred = match[1] if match else DEFAULT_PREFIX
    return (
        (inferred if prefix is None else prefix) + "…" + plaintext[-MASKED_TAIL_LENGTH:]
    )


def constant_time_equal(left: str, right: str) -> bool:
    """Compare values after padding both byte arrays to the same length."""
    first, second = left.encode(), right.encode()
    size = max(len(first), len(second))
    equal = hmac.compare_digest(first.ljust(size, b"\x00"), second.ljust(size, b"\x00"))
    return equal and len(first) == len(second)


def _normalize(row: Row) -> Row:
    record = dict(row)
    scopes = record.get("scopes")
    if isinstance(scopes, str):
        try:
            scopes = json.loads(scopes)
        except ValueError:
            # A corrupted permission list must grant no scopes.
            scopes = []
    record["scopes"] = (
        [str(scope) for scope in scopes] if isinstance(scopes, list) else []
    )
    for key in ("created_at", "expires_at", "last_used_at", "revoked_at"):
        if isinstance(record[key], str):
            record[key] = datetime.fromisoformat(record[key])
    return record


class DeviceTokens:
    """Persist device tokens through the application's bonded store."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def issue(
        self,
        device_id: str,
        *,
        scopes: Sequence[str] = (),
        expires_at: datetime | None = None,
        prefix: str = DEFAULT_PREFIX,
    ) -> IssuedDeviceToken:
        """Create a token and return the plaintext once."""
        plaintext = generate_plaintext_token(prefix)
        record = await self.store.create(
            _TABLE,
            {
                "id": str(uuid4()),
                "device_id": device_id,
                "hashed_token": hash_plaintext_token(plaintext),
                "masked": mask_plaintext_token(plaintext, prefix),
                "scopes": list(scopes),
                "expires_at": expires_at,
            },
        )
        return IssuedDeviceToken(_normalize(record), plaintext)

    async def verify(self, plaintext: str) -> Row | None:
        """Return a matching live credential or no token."""
        hashed = hash_plaintext_token(plaintext if isinstance(plaintext, str) else "")
        row = await self.store.find_one(_TABLE, hashed_token=hashed)
        if (
            row is None
            or not constant_time_equal(row["hashed_token"], hashed)
            or row["version"] != 1
        ):
            return None
        record = _normalize(row)
        if record["revoked_at"] is not None or (
            record["expires_at"] is not None
            and record["expires_at"] <= datetime.now(UTC)
        ):
            return None
        return record

    async def revoke(self, token_id: str) -> None:
        """Revoke a token without returning any new credential."""
        await self.store.update(
            _TABLE, {"revoked_at": datetime.now(UTC)}, id=token_id, revoked_at=None
        )

    async def record_use(self, token_id: str, ip: str | None = None) -> None:
        """Record last successful use and an optional IP address."""
        fields = {"last_used_at": datetime.now(UTC)}
        if ip:
            fields["last_used_ip"] = ip
        await self.store.update(_TABLE, fields, id=token_id)

    async def list(self, device_id: str) -> list[Row]:
        """Return device tokens newest first."""
        rows = await self.store.find_many(
            _TABLE,
            device_id=device_id,
            order_by="created_at",
            descending=True,
            limit=1000,
        )
        return [_normalize(row) for row in rows]

    async def rotate(self, token_id: str) -> IssuedDeviceToken:
        """Revoke the old credential and issue a replacement in one transaction."""
        async with self.store.transaction():
            previous = await self.store.update(
                _TABLE, {"revoked_at": datetime.now(UTC)}, id=token_id, revoked_at=None
            )
            if previous is None:
                raise LookupError("Active device auth token not found")
            record = _normalize(previous)
            return await self.issue(
                record["device_id"],
                scopes=record["scopes"],
                expires_at=record["expires_at"],
            )
