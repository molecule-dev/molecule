"""Check passwords against the HIBP range API without transmitting full hashes."""

import asyncio
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from hashlib import sha1
from typing import Protocol

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.cache import CacheOptions

DEFAULT_RANGE_URL = "https://api.pwnedpasswords.com/range"
_COUNT = re.compile(r"^[+-]?[0-9]+", re.ASCII)
type FetchRange = Callable[[str, Mapping[str, str]], Awaitable[httpx.Response]]


class BreachCheckCache(Protocol):
    async def get(self, key: str) -> object: ...
    async def set(self, key: str, value: str, options: CacheOptions) -> None: ...


@dataclass(frozen=True, repr=False)
class Sha1Split:
    prefix: str
    suffix: str


@dataclass(frozen=True)
class BreachCheckResult:
    pwned: bool
    count: int


def sha1_split(plaintext: str) -> Sha1Split:
    """Split the uppercase digest into the transmitted prefix and local suffix."""
    encoded = (
        plaintext.encode("utf-16-le", "surrogatepass")
        .decode("utf-16-le", "replace")
        .encode()
    )
    digest = sha1(encoded, usedforsecurity=False).hexdigest().upper()
    return Sha1Split(digest[:5], digest[5:])


def find_count_for_suffix(body: str, suffix: str) -> int:
    expected = suffix.upper()
    for line in body.splitlines():
        candidate, delimiter, value = line.partition(":")
        if delimiter and candidate.upper() == expected:
            count = _COUNT.match(value.lstrip())
            if not count or len(count[0]) > 308:
                return 0
            return max(0, int(count[0]))
    return 0


async def check_password(
    plaintext: str,
    *,
    api_url: str = DEFAULT_RANGE_URL,
    user_agent: str = "molecule-api-breach-check",
    padding: bool = True,
    cache: BreachCheckCache | None = None,
    cache_ttl_ms: int = 60_000,
    timeout_ms: int = 5_000,
    fetch: FetchRange | None = None,
) -> BreachCheckResult:
    """Return the local match count for a padded, optionally cached HIBP range."""
    split = sha1_split(plaintext)
    cache_key = f"breach-check:{split.prefix}:{'padded' if padding else 'plain'}"
    body = await cache.get(cache_key) if cache is not None else None
    if not isinstance(body, str):
        headers = {"User-Agent": user_agent}
        if padding:
            headers["Add-Padding"] = "true"
        url = f"{api_url.rstrip('/')}/{split.prefix}"
        transport = None
        if fetch is None:
            transport = PrivateEndpoint(timeout_ms / 1000)
            fetch = transport.get
        try:
            async with asyncio.timeout(timeout_ms / 1000):
                response = await fetch(url, headers)
        except (httpx.HTTPError, TimeoutError, ValueError):
            raise RuntimeError("The HIBP password range API request failed.") from None
        finally:
            if transport is not None:
                await transport.close()
        if not response.is_success:
            raise RuntimeError(
                f"The HIBP password range API returned HTTP {response.status_code}."
            )
        body = response.text
        if cache is not None:
            await cache.set(cache_key, body, CacheOptions(ttl=cache_ttl_ms / 1000))
    count = find_count_for_suffix(body, split.suffix)
    return BreachCheckResult(count > 0, count)
