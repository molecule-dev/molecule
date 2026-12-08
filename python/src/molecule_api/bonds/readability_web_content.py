"""Extract readable articles and Markdown from inert, bounded HTML documents."""

import asyncio
import re
import zlib
from urllib.parse import urljoin

import httpcore
import httpx
from bs4 import BeautifulSoup
from markdownify import MarkdownConverter
from readability import Document
from readability.readability import Unparseable

from molecule_api.bonds.public_network import PublicAddressError, PublicNetwork
from molecule_api.web_content import (
    MAX_CONTENT_CHARS,
    MAX_LINKS,
    WebContentFormat,
    WebContentLink,
    WebContentOptions,
    WebContentResult,
    WebContentSource,
    WebContentTooLarge,
    validate_content_url,
    validate_options,
    validate_source,
)

MAX_FETCH_BYTES = 3 * 1024 * 1024
MAX_REDIRECTS = 20
_REDIRECTS = {301, 302, 303, 307, 308}
_HTML_WHITESPACE = re.compile(r"[ \t\r\n\f]+")
_TITLE_TOKEN = re.compile(r"[A-Za-z0-9_]+")


def _text(value: str) -> str:
    return " ".join(value.split())


def _safe_link(value: object, base: str) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = httpx.URL(urljoin(base, value.strip()))
    except (ValueError, httpx.InvalidURL):
        return None
    if parsed.scheme in ("http", "https") and parsed.host and not parsed.userinfo:
        return str(parsed)
    return None


def _links(document: BeautifulSoup, base: str) -> list[WebContentLink]:
    links: list[WebContentLink] = []
    seen: set[str] = set()
    for anchor in document.find_all("a", href=True):
        url = _safe_link(anchor.get("href"), base)
        if url is not None and url not in seen:
            links.append({"url": url, "text": _text(anchor.get_text())[:200]})
            seen.add(url)
            if len(links) == MAX_LINKS:
                break
    return links


def _clean(document: BeautifulSoup) -> None:
    for tag in document.select("script, style, template, iframe, object, embed"):
        tag.decompose()


def _duplicates_title(heading: str, title: str) -> bool:
    heading_words = _TITLE_TOKEN.findall(heading.lower())
    title_words = set(_TITLE_TOKEN.findall(title.lower()))
    if not heading_words or not title_words:
        return heading == title
    uncommon = " ".join(word for word in heading_words if word not in title_words)
    return 4 * len(uncommon) < len(" ".join(heading_words))


def extract_readable(
    html: str,
    *,
    base_url: str = "",
    format: WebContentFormat = "markdown",
    include_links: bool = False,
    max_content_chars: int = MAX_CONTENT_CHARS,
) -> WebContentResult:
    if max_content_chars < 0:
        raise ValueError("The readable content limit must be nonnegative.")
    document = BeautifulSoup(html, "html.parser")
    _clean(document)
    base = document.select_one("base[href]")
    resolved_base = _safe_link(base.get("href"), base_url) if base is not None else None
    base_url = resolved_base or base_url
    title = document.title.get_text(strip=True) if document.title is not None else ""
    meta = document.select_one(
        'meta[name="description"][content], meta[property="og:description"][content]'
    )
    description = meta.get("content") if meta is not None else None
    body = document.body if document.body is not None else document

    semantic_articles = body.find_all("article", limit=2)
    if len(semantic_articles) == 1 and semantic_articles[0].find("p") is not None:
        article = BeautifulSoup(str(semantic_articles[0]), "html.parser")
        for navigation in article.select("nav, form, aside"):
            navigation.decompose()
    else:
        # Readability may fall back to a fragment that has no article text.
        try:
            article = BeautifulSoup(
                Document(str(body)).summary(html_partial=True, keep_all_images=True),
                "html.parser",
            )
        except Unparseable:
            article = BeautifulSoup("", "html.parser")
    _clean(article)
    heading = article.find(["h1", "h2"] if title else "h1")
    if heading is not None:
        heading_text = _text(heading.get_text())
        title = title or heading_text
        if _duplicates_title(heading_text, title):
            heading.decompose()
    for node in article.select("a[href], img[src]"):
        field = "href" if node.name == "a" else "src"
        raw = node.get(field)
        if (
            field == "href"
            and isinstance(raw, str)
            and raw.strip().lower().startswith(("mailto:", "tel:"))
        ):
            continue
        target = _safe_link(raw, base_url)
        if target is None:
            del node[field]
        else:
            node[field] = target

    article_text = _text(article.get_text())
    if article_text and format == "markdown":
        for node in article.find_all(string=True):
            if node.find_parent(["pre", "code", "textarea"]) is None:
                normalized = _HTML_WHITESPACE.sub(" ", node)
                if normalized != node:
                    node.replace_with(normalized)
        content = (
            MarkdownConverter(heading_style="ATX", table_infer_header=True)
            .convert_soup(article)
            .strip()
        )
    else:
        content = article_text or _text(body.get_text())
    encoded = content.encode("utf-16-le", errors="surrogatepass")
    truncated = len(encoded) > max_content_chars * 2
    if truncated:
        content = encoded[: max_content_chars * 2].decode("utf-16-le", errors="ignore")
    result: WebContentResult = {
        "content": content,
        "format": format,
        "truncated": truncated,
        "bytes": len(html.encode("utf-8", errors="replace")),
    }
    if title:
        result["title"] = title
    if isinstance(description, str) and description.strip():
        result["description"] = description.strip()
    if include_links:
        result["links"] = _links(document, base_url)
    return result


def _raw_options(options: WebContentOptions | None) -> WebContentOptions:
    settings = validate_options(options)
    if settings.get("mode") == "browser":
        raise ValueError(
            'Mode "browser" needs a browser engine. Use the hosted web content bond.'
        )
    if settings.get("settleMs", 0):
        raise ValueError('"options.settleMs" needs a browser engine.')
    return settings


class ReadabilityWebContent:
    def __init__(
        self,
        *,
        timeout_ms: float = 30_000,
        max_fetch_bytes: int = MAX_FETCH_BYTES,
        user_agent: str = "molecule-web-content/1.0 (+https://www.molecule.dev)",
        allow_private_targets: bool = False,
    ) -> None:
        if timeout_ms <= 0 or max_fetch_bytes < 1:
            raise ValueError("The web content timeout and fetch size must be positive.")
        self._timeout = timeout_ms / 1000
        self._maximum = max_fetch_bytes
        self._headers = {
            "User-Agent": user_agent,
            "Accept": "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1",
            "Accept-Encoding": "gzip, deflate",
        }
        self._pool = httpcore.AsyncConnectionPool(
            max_keepalive_connections=0,
            network_backend=None if allow_private_targets else PublicNetwork(),
        )

    async def close(self) -> None:
        await self._pool.aclose()

    async def _fetch(self, url: str) -> tuple[bytes, str, int, str | None]:
        current = validate_content_url(url)
        try:
            async with asyncio.timeout(self._timeout):
                for hop in range(MAX_REDIRECTS + 1):
                    async with self._pool.stream(
                        "GET", str(current), headers=self._headers
                    ) as response:
                        headers = httpx.Headers(response.headers)
                        location = headers.get("location")
                        if response.status in _REDIRECTS and location:
                            if hop == MAX_REDIRECTS:
                                raise ValueError(
                                    "The page exceeded the redirect limit."
                                )
                            current = validate_content_url(str(current.join(location)))
                            continue
                        encoding = headers.get("content-encoding", "identity").lower()
                        if encoding in {"gzip", "x-gzip"}:
                            decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
                        elif encoding == "deflate":
                            decoder = zlib.decompressobj()
                        elif encoding == "identity":
                            decoder = None
                        else:
                            raise ValueError(
                                "The page returned an unsupported content encoding."
                            )
                        body = bytearray()
                        async for chunk in response.aiter_stream():
                            remaining = self._maximum - len(body)
                            if decoder is not None:
                                chunk = decoder.decompress(chunk, remaining + 1)
                            if len(chunk) > remaining:
                                raise WebContentTooLarge(
                                    f"The page exceeded the {self._maximum} byte limit."
                                )
                            body.extend(chunk)
                        if decoder is not None and (
                            not decoder.eof or decoder.unused_data
                        ):
                            raise ValueError(
                                "The page returned invalid compressed content."
                            )
                        return (
                            bytes(body),
                            str(current),
                            response.status,
                            headers.get("content-type"),
                        )
        except (TimeoutError, httpcore.TimeoutException):
            raise TimeoutError("The web content request timed out.") from None
        except PublicAddressError:
            raise ValueError("The page did not resolve to a public address.") from None
        except zlib.error:
            raise ValueError("The page returned invalid compressed content.") from None
        except (httpcore.NetworkError, httpcore.ProtocolError, OSError) as error:
            raise OSError(
                f"The web content request failed ({type(error).__name__})."
            ) from None
        raise RuntimeError("The web content fetch completed without a response.")

    async def fetch(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        plan, settings = validate_source(source, fetch=True), _raw_options(options)
        body, final_url, status, content_type = await self._fetch(plan["url"])
        result = await asyncio.to_thread(
            extract_readable,
            body.decode("utf-8", errors="replace"),
            base_url=final_url,
            format=settings.get("format", "markdown"),
            include_links=settings.get("includeLinks", False),
        )
        result["url"], result["finalUrl"], result["statusCode"], result["bytes"] = (
            plan["url"],
            final_url,
            status,
            len(body),
        )
        if content_type:
            result["contentType"] = content_type
        return result

    async def extract(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        plan, settings = validate_source(source, fetch=False), _raw_options(options)
        result = await asyncio.to_thread(
            extract_readable,
            plan["html"],
            base_url=plan.get("baseUrl", ""),
            format=settings.get("format", "markdown"),
            include_links=settings.get("includeLinks", False),
        )
        if "baseUrl" in plan:
            result["url"] = plan["baseUrl"]
        return result
