"""Portable HMAC cookies and response headers matching the Hono bond."""

import hmac
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from math import floor
from urllib.parse import quote

from molecule_api.cookie_parser import (
    CookieParseOptions,
    CookieParser,
    CookieSecrets,
    CookieSigningKey,
    _decode,
    cookie_mac,
)
from molecule_api.security import web_utf8

_NAME = re.compile(r"[\x21-\x3a\x3c\x3e-\x7e]+")
_VALUE = re.compile(r"[\x21-\x3a\x3c-\x7e]*")
_PATH = re.compile(r"[\x20-\x3a\x3d-\x7e]*")
_DOMAIN = re.compile(
    r"\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*",
    re.ASCII | re.IGNORECASE,
)


def _wire_decode(value: str) -> str:
    try:
        return _decode(value)
    except (UnicodeError, ValueError):
        return value


class HonoCookieParser(CookieParser):
    _unquote = False
    _recover_decode = False

    def __init__(
        self,
        secret: CookieSecrets = None,
        *,
        decode: Callable[[str], str] = _wire_decode,
    ) -> None:
        super().__init__(secret, decode=decode)

    @classmethod
    def from_environment(cls) -> "HonoCookieParser":
        return cls(os.getenv("SESSION_SECRET"))

    def get_signing_key(self) -> CookieSigningKey | None:
        """Use the current key to sign new cookies while accepting historical keys."""
        return CookieSigningKey(self._keys[0]) if self._keys else None


def create_hono_cookie_parser(
    secret: CookieSecrets, options: CookieParseOptions
) -> HonoCookieParser:
    return HonoCookieParser(secret, **options)


async def import_cookie_key(secret: str) -> CookieSigningKey:
    material = web_utf8(secret)
    if not material:
        raise ValueError("A cookie signing secret is required.")
    return CookieSigningKey(material)


async def verify_cookie(value: str, signature: str, key: CookieSigningKey) -> bool:
    return signature.isascii() and hmac.compare_digest(
        cookie_mac(key.material, value), signature.encode("ascii")
    )


@dataclass(frozen=True)
class CookieOptions:
    domain: str | None = None
    path: str | None = "/"
    expires: datetime | None = None
    max_age: int | float | None = None
    http_only: bool = False
    secure: bool = False
    partitioned: bool = False
    priority: str | None = None
    same_site: str | bool = False
    signed: bool = False
    encode: Callable[[str], str] | None = None


async def serialize_cookie(
    name: str, value: str, options: CookieOptions, key: CookieSigningKey | None = None
) -> str:
    """Serialize one Set-Cookie header with Express millisecond expiry semantics."""
    if not _NAME.fullmatch(name):
        raise ValueError("Invalid cookie name.")
    if options.signed:
        if key is None:
            raise ValueError(
                "Signed cookies require a configured cookie signing secret."
            )
        value = f"s:{value}.{cookie_mac(key.material, value).decode('ascii')}"
    encoded = options.encode(value) if options.encode else quote(value, safe="~!*'()")
    if not _VALUE.fullmatch(encoded):
        raise ValueError("Invalid cookie value.")
    parts = [f"{name}={encoded}"]
    expires = options.expires
    if options.max_age is not None:
        try:
            seconds = floor(options.max_age / 1000)
            expires = datetime.now(UTC) + timedelta(milliseconds=options.max_age)
        except (ValueError, OverflowError):
            raise ValueError("Invalid cookie max age.") from None
        parts.append(f"Max-Age={seconds}")
    if options.domain:
        if not _DOMAIN.fullmatch(options.domain):
            raise ValueError("Invalid cookie domain.")
        parts.append(f"Domain={options.domain}")
    if options.path:
        if not _PATH.fullmatch(options.path):
            raise ValueError("Invalid cookie path.")
        parts.append(f"Path={options.path}")
    if expires:
        expiry = (
            expires.replace(tzinfo=UTC)
            if expires.tzinfo is None
            else expires.astimezone(UTC)
        )
        if expiry.year < 1601:
            raise ValueError("Invalid cookie expiry.")
        parts.append(f"Expires={format_datetime(expiry, usegmt=True)}")
    if options.http_only:
        parts.append("HttpOnly")
    if options.secure:
        parts.append("Secure")
    if options.partitioned:
        parts.append("Partitioned")
    if priority := options.priority:
        priority = priority.lower()
        if priority not in {"low", "medium", "high"}:
            raise ValueError("Invalid cookie priority.")
        parts.append(f"Priority={priority.title()}")
    if same_site := options.same_site:
        same_site = "strict" if same_site is True else same_site.lower()
        if same_site not in {"strict", "lax", "none"}:
            raise ValueError("Invalid cookie SameSite policy.")
        parts.append(f"SameSite={same_site.title()}")
    return "; ".join(parts)
