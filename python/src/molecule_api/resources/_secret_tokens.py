"""Shared primitives for hashed API credentials."""

import hmac
import re
from datetime import UTC, datetime
from hashlib import sha256

from pydantic import BaseModel, ConfigDict, Field, field_validator

from molecule_api.config import parse_config_json
from molecule_api.database import Row
from molecule_api.js_values import js_string

PLAINTEXT_BYTES = 32
MASKED_TAIL_LENGTH = 4


class TokenProps(BaseModel):
    """The common storage schema for hashed user and device credentials."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: str | None = None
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


def _node_utf8(value: str) -> bytes:
    try:
        return value.encode()
    except UnicodeEncodeError:
        return (
            value.encode("utf-16-le", "surrogatepass")
            .decode("utf-16-le", "replace")
            .encode()
        )


def hash_plaintext_token(plaintext: str) -> str:
    """Derive the SHA-256 digest that is stored in the database."""
    return sha256(_node_utf8(plaintext)).hexdigest()


def mask_token(plaintext: str, prefix: str | None, default: str) -> str:
    """Return the prefix and final four characters for safe display."""
    if prefix is None:
        match = re.match(r"^([a-z]+(?:_[a-z]+)*_)", plaintext)
        prefix = match[1] if match else default
    if plaintext.isascii():
        tail = plaintext[-MASKED_TAIL_LENGTH:]
    else:
        tail = plaintext.encode("utf-16-le", "surrogatepass")[
            -2 * MASKED_TAIL_LENGTH :
        ].decode("utf-16-le", "surrogatepass")
    return prefix + "…" + tail


def constant_time_equal(left: str, right: str) -> bool:
    """Compare UTF-8 bytes after padding both arrays to the same length."""
    first, second = _node_utf8(left), _node_utf8(right)
    size = max(len(first), len(second))
    equal = hmac.compare_digest(first.ljust(size, b"\x00"), second.ljust(size, b"\x00"))
    return equal and len(first) == len(second)


def normalize_token_record(row: Row) -> Row:
    """Normalize permissions and timestamps returned by either database bond."""
    record = dict(row)
    scopes = record.get("scopes")
    if isinstance(scopes, str):
        try:
            parsed = parse_config_json(scopes)
        except (ValueError, RecursionError):
            # A corrupted permission list must grant no scopes.
            scopes = []
        else:
            scopes = (
                [js_string(scope) for scope in parsed]
                if isinstance(parsed, list)
                else []
            )
    record["scopes"] = scopes if isinstance(scopes, list) else []
    for key in ("created_at", "expires_at", "last_used_at", "revoked_at"):
        value = record.get(key)
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        if value is not None and not isinstance(value, datetime):
            raise ValueError("Expected a token timestamp")
        if isinstance(value, datetime) and value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        if value is None and key == "created_at":
            value = datetime.fromtimestamp(0, UTC)
        record[key] = value
    return record


def verify_token_record(row: Row | None, digest: str) -> Row | None:
    """Recheck the digest and reject revoked, expired or malformed rows."""
    if row is None:
        return None
    stored = row.get("hashed_token")
    if not isinstance(stored, str) or not constant_time_equal(stored, digest):
        return None
    version = row.get("version")
    if type(version) is not int or version != 1:
        return None
    try:
        record = normalize_token_record(row)
    except (TypeError, ValueError):
        # Invalid persisted timestamps cannot grant access.
        return None
    expires = record["expires_at"]
    if record["revoked_at"] is not None or (
        expires is not None and expires <= datetime.now(UTC)
    ):
        return None
    return record
