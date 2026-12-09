"""Check HIBP range semantics while keeping secrets out of the request."""

import asyncio
import os
import re

import httpx
import pytest

from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.breach_check import check_password, find_count_for_suffix, sha1_split


async def test_hash_prefix_padding_and_cache():
    phrase = "synthetic fixture £"
    split = sha1_split(phrase)
    requests = []

    async def fetch(url, headers):
        requests.append((url, headers))
        assert bool(phrase not in url and split.suffix not in url)
        return httpx.Response(200, text=f"unmatched:12\r\n{split.suffix.lower()}:3\r\n")

    cache = MemoryCache()
    first = await check_password(phrase, fetch=fetch, cache=cache)
    assert first.pwned and first.count == 3
    assert await check_password(phrase, fetch=fetch, cache=cache) == first
    assert len(requests) == 1
    assert re.fullmatch(
        r"https://api.pwnedpasswords.com/range/[0-9A-F]{5}", requests[0][0]
    )
    assert requests[0][1] == {
        "User-Agent": "molecule-api-breach-check",
        "Add-Padding": "true",
    }
    await check_password(phrase, fetch=fetch, cache=cache, padding=False)
    assert len(requests) == 2 and "Add-Padding" not in requests[1][1]
    assert find_count_for_suffix(f"{split.suffix}:0\n", split.suffix) == 0
    assert find_count_for_suffix(f"{split.suffix}:-3\n", split.suffix) == 0
    assert sha1_split("\ud83d").prefix == sha1_split("\ufffd").prefix


async def test_request_timeout_and_remote_errors_are_bounded():
    async def delayed(_url, _headers):
        await asyncio.sleep(1)

    async def unavailable(_url, _headers):
        return httpx.Response(503, text="untrusted diagnostic")

    with pytest.raises(RuntimeError, match="request failed"):
        await check_password("synthetic fixture", fetch=delayed, timeout_ms=5)
    with pytest.raises(RuntimeError, match="HTTP 503"):
        await check_password("synthetic fixture", fetch=unavailable)


async def test_live_public_range():
    if os.getenv("MOLECULE_TEST_BREACH_CHECK_LIVE") != "1":
        pytest.skip("Set MOLECULE_TEST_BREACH_CHECK_LIVE=1 for the public HIBP API")
    result = await check_password("password", timeout_ms=20_000)
    assert result.pwned and result.count > 0
