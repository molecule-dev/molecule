"""Issue and verify scoped API keys in the application's bonded database."""

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from secrets import token_urlsafe
from typing import Literal, TypedDict, cast
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, field_validator

from molecule_api.database import DataStore
from molecule_api.resource import Resource
from molecule_api.resources._secret_tokens import (
    MASKED_TAIL_LENGTH,
    PLAINTEXT_BYTES,
    constant_time_equal,
    hash_plaintext_token,
    mask_token,
    normalize_token_record,
)

__all__ = [
    "DEFAULT_PREFIX",
    "MASKED_TAIL_LENGTH",
    "PLAINTEXT_BYTES",
    "ApiKey",
    "ApiKeyHashVersion",
    "ApiKeyProps",
    "ApiKeys",
    "CreateApiKeyResult",
    "constant_time_equal",
    "generate_plaintext_token",
    "hash_plaintext_token",
    "mask_plaintext_token",
    "resource",
]

DEFAULT_PREFIX = "sk_"
_TABLE = "api_keys"
type ApiKeyHashVersion = Literal[1]


class ApiKeyProps(BaseModel):
    """Validate the storage-facing fields published by the API key resource."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: str | None = None
    user_id: str
    name: str
    hashed_token: str = Field(repr=False)
    masked: str
    scopes: list[str]
    last_used_at: str | None = None
    expires_at: str | None = None
    created_at: str | None = None
    revoked_at: str | None = None
    version: int

    @field_validator("id", "created_at")
    @classmethod
    def validate_optional_string(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("An explicitly supplied field must contain a string")
        return value


resource = Resource("ApiKey", _TABLE, ApiKeyProps)


class ApiKey(TypedDict):
    """Stored key metadata and digest."""

    id: str
    user_id: str
    name: str
    hashed_token: str
    masked: str
    scopes: list[str]
    last_used_at: datetime | None
    expires_at: datetime | None
    created_at: datetime
    revoked_at: datetime | None
    version: ApiKeyHashVersion


@dataclass(frozen=True)
class CreateApiKeyResult:
    """The persisted record and the one-time plaintext delivery value."""

    api_key: ApiKey = field(repr=False)
    plaintext: str = field(repr=False)


def generate_plaintext_token(prefix: str = DEFAULT_PREFIX) -> str:
    return prefix + token_urlsafe(PLAINTEXT_BYTES)


def mask_plaintext_token(plaintext: str, prefix: str | None = None) -> str:
    return mask_token(plaintext, prefix, DEFAULT_PREFIX)


class ApiKeys:
    """Create, rotate, revoke and verify API keys."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create(
        self,
        user_id: str,
        name: str,
        *,
        scopes: Sequence[str] = (),
        expires_at: datetime | None = None,
        prefix: str = DEFAULT_PREFIX,
    ) -> CreateApiKeyResult:
        plaintext = generate_plaintext_token(prefix)
        row = await self.store.create(
            _TABLE,
            {
                "id": str(uuid4()),
                "user_id": user_id,
                "name": name,
                "hashed_token": hash_plaintext_token(plaintext),
                "masked": mask_plaintext_token(plaintext, prefix),
                "scopes": list(scopes),
                "expires_at": expires_at,
                "version": 1,
            },
        )
        return CreateApiKeyResult(cast(ApiKey, normalize_token_record(row)), plaintext)

    async def verify(self, plaintext: str) -> ApiKey | None:
        digest = hash_plaintext_token(plaintext if isinstance(plaintext, str) else "")
        row = await self.store.find_one(_TABLE, hashed_token=digest)
        if row is None:
            return None
        stored_digest = row.get("hashed_token")
        if not isinstance(stored_digest, str) or not constant_time_equal(
            stored_digest, digest
        ):
            return None
        try:
            record = cast(ApiKey, normalize_token_record(row))
        except (TypeError, ValueError):
            # Invalid persisted timestamps cannot grant access.
            return None
        if record["revoked_at"] is not None or (
            record["expires_at"] is not None
            and record["expires_at"] <= datetime.now(UTC)
        ):
            return None
        return record

    async def revoke(self, key_id: str) -> None:
        await self.store.update(
            _TABLE, {"revoked_at": datetime.now(UTC)}, id=key_id, revoked_at=None
        )

    async def record_use(self, key_id: str) -> None:
        await self.store.update(_TABLE, {"last_used_at": datetime.now(UTC)}, id=key_id)

    async def rotate(self, key_id: str) -> CreateApiKeyResult:
        """Create a replacement and retire the original in the same transaction."""
        async with self.store.transaction():
            previous = await self.store.update(
                _TABLE, {"revoked_at": datetime.now(UTC)}, id=key_id, revoked_at=None
            )
            if previous is None:
                raise LookupError("Active API key not found")
            record = cast(ApiKey, normalize_token_record(previous))
            return await self.create(
                record["user_id"],
                record["name"],
                scopes=record["scopes"],
                expires_at=record["expires_at"],
            )
