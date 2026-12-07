"""Issue, verify, revoke, and rotate scoped device credentials."""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from secrets import token_urlsafe
from uuid import uuid4

from molecule_api.database import DataStore, Row
from molecule_api.resource import Resource
from molecule_api.resources._secret_tokens import (
    MASKED_TAIL_LENGTH,
    PLAINTEXT_BYTES,
    TokenProps,
    constant_time_equal,
    hash_plaintext_token,
    mask_token,
    normalize_token_record,
    verify_token_record,
)

__all__ = [
    "DEFAULT_PREFIX",
    "MASKED_TAIL_LENGTH",
    "PLAINTEXT_BYTES",
    "DeviceTokenProps",
    "DeviceTokens",
    "IssuedDeviceToken",
    "constant_time_equal",
    "generate_plaintext_token",
    "hash_plaintext_token",
    "mask_plaintext_token",
    "resource",
]

DEFAULT_PREFIX = "dvt_"
_TABLE = "device_auth_tokens"


class DeviceTokenProps(TokenProps):
    """Validate the device credential fields published by the resource."""

    device_id: str
    last_used_ip: str | None = None


resource = Resource("DeviceAuthToken", _TABLE, DeviceTokenProps)


@dataclass(frozen=True, repr=False)
class IssuedDeviceToken:
    """The token record and the one-time plaintext delivery value."""

    token: Row
    plaintext: str


def generate_plaintext_token(prefix: str = DEFAULT_PREFIX) -> str:
    """Mint a random URL-safe device credential with the selected prefix."""
    return prefix + token_urlsafe(PLAINTEXT_BYTES)


def mask_plaintext_token(plaintext: str, prefix: str | None = None) -> str:
    """Return the prefix and final four characters for safe display."""
    return mask_token(plaintext, prefix, DEFAULT_PREFIX)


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
        return IssuedDeviceToken(normalize_token_record(record), plaintext)

    async def verify(self, plaintext: str) -> Row | None:
        """Return a matching live credential or no token."""
        hashed = hash_plaintext_token(plaintext if isinstance(plaintext, str) else "")
        row = await self.store.find_one(_TABLE, hashed_token=hashed)
        if row is None or row.get("version") != 1:
            return None
        return verify_token_record(row, hashed)

    async def revoke(self, token_id: str) -> None:
        """Revoke a token without returning any new credential."""
        await self.store.update(
            _TABLE, {"revoked_at": datetime.now(UTC)}, id=token_id, revoked_at=None
        )

    async def record_use(self, token_id: str, ip: str | None = None) -> None:
        """Record last successful use and an optional IP address."""
        fields = {"last_used_at": datetime.now(UTC)}
        if isinstance(ip, str) and ip:
            fields["last_used_ip"] = ip
        await self.store.update(_TABLE, fields, id=token_id)

    async def list(self, device_id: str) -> list[Row]:
        """Return device tokens newest first."""
        rows = await self.store.find_many(
            _TABLE,
            device_id=device_id,
            order_by="created_at",
            descending=True,
            limit=None,
        )
        return [normalize_token_record(row) for row in rows]

    async def rotate(self, token_id: str) -> IssuedDeviceToken:
        """Revoke the old credential and issue a replacement in one transaction."""
        async with self.store.transaction():
            previous = await self.store.update(
                _TABLE, {"revoked_at": datetime.now(UTC)}, id=token_id, revoked_at=None
            )
            if previous is None:
                raise LookupError("Active device auth token not found")
            record = normalize_token_record(previous)
            return await self.issue(
                record["device_id"],
                scopes=record["scopes"],
                expires_at=record["expires_at"],
            )
