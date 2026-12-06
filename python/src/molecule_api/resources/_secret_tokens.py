"""Shared primitives for hashed API credentials."""

import hmac
import json
import re
from datetime import UTC, datetime
from hashlib import sha256

from molecule_api.database import Row

PLAINTEXT_BYTES = 32
MASKED_TAIL_LENGTH = 4


def hash_plaintext_token(plaintext: str) -> str:
    """Derive the SHA-256 digest that is stored in the database."""
    return sha256(plaintext.encode()).hexdigest()


def mask_token(plaintext: str, prefix: str | None, default: str) -> str:
    """Return the prefix and final four characters for safe display."""
    match = re.match(r"^([a-z]+(?:_[a-z]+)*_)", plaintext)
    inferred = match[1] if match else default
    return (
        (inferred if prefix is None else prefix) + "…" + plaintext[-MASKED_TAIL_LENGTH:]
    )


def constant_time_equal(left: str, right: str) -> bool:
    """Compare UTF-8 bytes after padding both arrays to the same length."""
    first, second = left.encode(), right.encode()
    size = max(len(first), len(second))
    equal = hmac.compare_digest(first.ljust(size, b"\x00"), second.ljust(size, b"\x00"))
    return equal and len(first) == len(second)


def normalize_token_record(row: Row) -> Row:
    """Normalize permissions and timestamps returned by either database bond."""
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
        value = record[key]
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        if isinstance(value, datetime) and value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        record[key] = value
    return record
