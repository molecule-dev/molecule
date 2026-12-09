"""Shared HTTP and HTML support for link previews and oEmbed discovery."""

import asyncio
import zlib
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from html.parser import HTMLParser
from inspect import isawaitable
from ipaddress import ip_address
from typing import Protocol, TypedDict

import httpcore
import httpx

from molecule_api.bonds.public_network import PublicAddressError, PublicNetwork
from molecule_api.public_ip import (
    PublicAddress,
    is_public_ipv4,
    is_public_ipv6,
    resolve_public_addresses,
)

HTML_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"
HTML_TYPES = ("text/html", "application/xhtml+xml")
type Fetch = Callable[[str, dict[str, str]], Awaitable[httpx.Response]]
type HostLookup = Callable[[str], Awaitable[Sequence[PublicAddress]]]


class MetadataOptions(TypedDict, total=False):
    fetch: Fetch
    userAgent: str
    timeoutMs: float
    maxBodyBytes: int
    maxRedirects: int
    cacheTtlMs: int
    allowPrivateNetworks: bool


class MetadataCache[T](Protocol):
    def get(self, key: str) -> T | None | Awaitable[T | None]: ...
    def set(self, key: str, value: T, ttl_ms: int) -> None | Awaitable[None]: ...


async def cache_read[T](cache: MetadataCache[T] | None, key: str) -> T | None:
    if cache is None:
        return None
    value = cache.get(key)
    return await value if isawaitable(value) else value


async def cache_write[T](
    cache: MetadataCache[T] | None, key: str, value: T, ttl_ms: int
) -> None:
    if cache is not None:
        completion = cache.set(key, value, ttl_ms)
        if isawaitable(completion):
            await completion


class MetadataError(ValueError):
    def __init__(self, code: str, message: str, url: str) -> None:
        super().__init__(message)
        self.code, self.url = code, url


class FetchedText(TypedDict):
    body: str
    finalUrl: str
    contentType: str


def _hostname(value: str) -> str:
    host = value.lower().rstrip(".")
    return host[1:-1] if host.startswith("[") and host.endswith("]") else host


def is_private_ipv4(address: str) -> bool:
    return not is_public_ipv4(address)


def is_private_ipv6(address: str) -> bool:
    return not is_public_ipv6(address)


def is_private_address(address: str) -> bool:
    return is_private_ipv6(address) if ":" in address else is_private_ipv4(address)


def is_ip_literal(hostname: str) -> bool:
    try:
        ip_address(_hostname(hostname))
    except ValueError:
        return False
    return True


def is_private_host(hostname: str) -> bool:
    """Block local names and non-public address literals without DNS."""
    host = _hostname(hostname)
    if not host or host in {"localhost", "broadcasthost"}:
        return True
    if host.endswith((".localhost", ".local", ".internal", ".intranet")):
        return True
    return (
        is_private_address(host)
        if ":" in host or host.replace(".", "").isdigit()
        else False
    )


async def host_resolves_to_private(
    hostname: str, dns_lookup: HostLookup = resolve_public_addresses
) -> bool:
    """Refuse a hostname unless every resolved address is public."""
    try:
        records = await dns_lookup(hostname)
        return not records or any(
            is_private_address(record["address"]) for record in records
        )
    except Exception:  # noqa: BLE001 - custom resolvers can fail in any provider-specific way.
        return True


async def is_host_blocked(
    hostname: str, dns_lookup: HostLookup = resolve_public_addresses
) -> bool:
    """Apply literal and DNS checks while avoiding DNS for public IP literals."""
    return is_private_host(hostname) or (
        not is_ip_literal(hostname)
        and await host_resolves_to_private(hostname, dns_lookup)
    )


def validate_url(
    raw: str, allow_private: bool, error: type[MetadataError]
) -> httpx.URL:
    try:
        url = httpx.URL(raw)
    except httpx.InvalidURL:
        raise error("invalid-url", "Invalid URL", raw) from None
    if not url.scheme:
        raise error("invalid-url", "URL must be absolute", raw)
    if url.scheme not in {"http", "https"}:
        raise error("unsupported-protocol", "URL must use HTTP or HTTPS", raw)
    if not url.host or url.userinfo:
        raise error("invalid-url", "URL must have a host and no user information", raw)
    if not allow_private and is_private_host(url.host):
        raise error("private-network-blocked", "The URL host is not public", raw)
    return url.copy_with(raw_path=url.raw_path)


@dataclass(frozen=True)
class _Response:
    status: int
    headers: httpx.Headers
    chunks: AsyncIterable[bytes]


@asynccontextmanager
async def _request(
    pool: httpcore.AsyncConnectionPool,
    url: httpx.URL,
    headers: dict[str, str],
    fetch: Fetch | None,
) -> AsyncIterator[_Response]:
    if fetch is None:
        async with pool.stream(
            "GET", str(url.copy_with(fragment=None)), headers=list(headers.items())
        ) as upstream:
            yield _Response(
                upstream.status,
                httpx.Headers(upstream.headers),
                upstream.aiter_stream(),
            )
    else:
        response = await fetch(str(url), headers)
        try:
            if response.is_stream_consumed:
                decoded_headers = httpx.Headers(response.headers)
                decoded_headers.pop("content-encoding", None)

                async def buffered() -> AsyncIterator[bytes]:
                    yield response.content

                yield _Response(response.status_code, decoded_headers, buffered())
            else:
                yield _Response(
                    response.status_code, response.headers, response.aiter_raw()
                )
        finally:
            await response.aclose()


async def _truncated(chunks: AsyncIterable[bytes], encoding: str, limit: int) -> str:
    if limit <= 0:
        return ""
    if encoding in {"gzip", "x-gzip"}:
        decompressor = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
    elif encoding == "deflate":
        decompressor = zlib.decompressobj()
    elif encoding in {"identity", ""}:
        decompressor = None
    else:
        raise ValueError("Unsupported response compression")
    result = bytearray()
    async for chunk in chunks:
        remaining = limit - len(result)
        if decompressor is not None:
            result.extend(decompressor.decompress(chunk, max_length=remaining))
        else:
            result.extend(chunk[:remaining])
        if len(result) >= limit:
            break
    return result.decode("utf-8-sig", errors="replace")


async def fetch_text(
    url: str,
    options: MetadataOptions,
    *,
    error: type[MetadataError],
    user_agent: str,
    maximum: int,
    accept: str,
    accepted: tuple[str, ...] | None,
) -> FetchedText:
    allow_private = options.get("allowPrivateNetworks", False)
    current = validate_url(url, allow_private, error)
    fetch = options.get("fetch")
    limit = options.get("maxBodyBytes", maximum)
    redirects = max(0, options.get("maxRedirects", 5))
    headers = {
        "user-agent": options.get("userAgent", user_agent),
        "accept": accept,
        "accept-language": "en;q=0.9, *;q=0.5",
        "accept-encoding": "gzip, deflate",
    }
    try:
        async with (
            asyncio.timeout(max(0, options.get("timeoutMs", 5_000)) / 1000),
            httpcore.AsyncConnectionPool(
                max_keepalive_connections=0,
                network_backend=PublicNetwork()
                if not allow_private and fetch is None
                else None,
            ) as pool,
        ):
            for hop in range(redirects + 1):
                if (
                    fetch is not None
                    and not allow_private
                    and await is_host_blocked(current.host)
                ):
                    raise error(
                        "private-network-blocked",
                        "The URL host does not resolve publicly",
                        str(current),
                    )
                async with _request(pool, current, headers, fetch) as response:
                    if 300 <= response.status < 400:
                        location = response.headers.get("location")
                        if not location:
                            raise error(
                                "http-error",
                                f"HTTP {response.status} has no redirect location",
                                str(current),
                            )
                        if hop == redirects:
                            raise error(
                                "too-many-redirects",
                                "The response exceeded the redirect limit",
                                str(current),
                            )
                        try:
                            target = str(current.join(location))
                        except httpx.InvalidURL:
                            raise error(
                                "http-error", "Invalid redirect location", str(current)
                            ) from None
                        current = validate_url(target, allow_private, error)
                        continue
                    if not 200 <= response.status < 300:
                        raise error(
                            "http-error", f"HTTP {response.status}", str(current)
                        )
                    content_type = (
                        response.headers.get("content-type", "")
                        .partition(";")[0]
                        .strip()
                        .lower()
                    )
                    if accepted is not None and not content_type.startswith(accepted):
                        raise error(
                            "unsupported-content-type",
                            "The page returned an unsupported content type",
                            str(current),
                        )
                    encoding = (
                        response.headers.get("content-encoding", "identity")
                        .strip()
                        .lower()
                    )
                    body = await _truncated(response.chunks, encoding, limit)
                    return {
                        "body": body,
                        "finalUrl": str(current),
                        "contentType": content_type,
                    }
    except MetadataError:
        raise
    except (TimeoutError, httpcore.TimeoutException, httpx.TimeoutException):
        raise error("timeout", "The request timed out", str(current)) from None
    except PublicAddressError:
        raise error(
            "private-network-blocked",
            "The URL host does not resolve publicly",
            str(current),
        ) from None
    except (
        OSError,
        ValueError,
        RuntimeError,
        httpx.HTTPError,
        httpcore.NetworkError,
        httpcore.ProtocolError,
        zlib.error,
    ):
        raise error("fetch-failed", "The request failed", str(current)) from None
    raise error("fetch-failed", "The request finished without a response", str(current))


class HtmlHead(HTMLParser):
    def __init__(self, html: str) -> None:
        super().__init__(convert_charrefs=True)
        self.meta: dict[tuple[str, str], str] = {}
        self.title: list[str] = []
        self.oembed_href: str | None = None
        self._stopped = self._inc_title = self._saw_title = False
        self.feed(html[:262_144])

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._stopped:
            return
        fields = dict(attrs)
        if tag == "meta" and (
            content := (fields.get("content") or "").replace("\xa0", " ").strip()
        ):
            for key in ("name", "property"):
                if name := fields.get(key):
                    self.meta.setdefault((key, name.lower()), content)
        elif tag == "title" and not self._saw_title:
            self._saw_title = self._inc_title = True
        elif (
            tag == "link"
            and self.oembed_href is None
            and (fields.get("type") or "").lower() == "application/json+oembed"
        ):
            self.oembed_href = (fields.get("href") or "").strip() or None

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._inc_title = False
        elif tag == "head":
            self._stopped = True

    def handle_data(self, data: str) -> None:
        if self._inc_title and not self._stopped:
            self.title.append(data)


def resolve_url(value: str | None, base_url: str) -> str | None:
    if not value:
        return None
    try:
        url = httpx.URL(base_url).join(value)
    except httpx.InvalidURL:
        return None
    if url.scheme not in {"http", "https"} or not url.host or url.userinfo:
        return None
    return str(url.copy_with(raw_path=url.raw_path))
