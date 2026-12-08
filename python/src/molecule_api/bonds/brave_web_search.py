"""Brave Search REST provider."""

import os
from collections.abc import Mapping

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.config import parse_config_json
from molecule_api.secrets import SecretDefinition
from molecule_api.web_search import (
    MAX_COUNT,
    MAX_QUERY_CHARS,
    WebSearchConfig,
    WebSearchOptions,
    WebSearchResult,
    WebSearchResultItem,
)


class BraveWebSearchError(Exception):
    def __init__(
        self, message: str, status: int, *, retry_after_seconds: int | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.retry_after_seconds = retry_after_seconds


def _results(items: object) -> list[WebSearchResultItem]:
    if not isinstance(items, list):
        return []
    results: list[WebSearchResultItem] = []
    for raw in items:
        if not isinstance(raw, Mapping):
            continue
        title, url, description = (
            raw.get("title"),
            raw.get("url"),
            raw.get("description"),
        )
        item: WebSearchResultItem = {
            "title": title if isinstance(title, str) else "",
            "url": url if isinstance(url, str) else "",
        }
        if isinstance(description, str) and description:
            item["description"] = description
        results.append(item)
    return results


class BraveWebSearch:
    name = "brave"
    secret_definitions = (
        SecretDefinition(
            "BRAVE_SEARCH_API_KEY",
            "Brave Search API subscription token — subscribe at https://brave.com/search/api/ "
            "(the Search plan includes free monthly credits); the key starts with BSAV.",
            help_url="https://brave.com/search/api/",
            required=True,
            example="BSAV...",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout_ms: float = 15_000,
        defaults: WebSearchConfig | None = None,
    ) -> None:
        self._key = (
            api_key if api_key is not None else os.getenv("BRAVE_SEARCH_API_KEY")
        )
        endpoint = (
            base_url
            if base_url is not None
            else os.getenv("BRAVE_SEARCH_BASE_URL", "https://api.search.brave.com")
        )
        try:
            self._http = JsonHttpClient(
                validate_services_url(endpoint), timeout=timeout_ms / 1000
            )
        except ValueError:
            raise ValueError(
                "BRAVE_SEARCH_BASE_URL requires HTTPS or a private HTTP endpoint."
            ) from None
        self._defaults = dict(defaults or {})

    async def search(
        self, query: str, options: WebSearchOptions | None = None
    ) -> WebSearchResult:
        if not isinstance(query, str) or not query.strip():
            raise BraveWebSearchError('"query" must be non-empty text.', 0)
        length = len(query.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > MAX_QUERY_CHARS:
            raise BraveWebSearchError(
                f"The query is {length} characters; the limit is {MAX_QUERY_CHARS}.", 0
            )
        if not self._key:
            raise BraveWebSearchError(
                "BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ "
                "and put the key in the API .env.",
                0,
            )
        settings = self._defaults | {
            key: value for key, value in (options or {}).items() if value is not None
        }
        count = settings.get("count", 5)
        if type(count) is not int:
            raise BraveWebSearchError('"count" must be a whole number.', 0)
        params: dict[str, str] = {
            "q": query,
            "count": str(max(1, min(MAX_COUNT, count))),
        }
        for option, field in (("country", "country"), ("searchLang", "search_lang")):
            value = settings.get(option)
            if isinstance(value, str) and value:
                params[field] = value
        try:
            status, raw = await self._http.request(
                "GET",
                "res/v1/web/search",
                query=params,
                headers={"X-Subscription-Token": self._key},
                response_format="bytes",
            )
        except VendorError as error:
            status = error.status or 0
            raise BraveWebSearchError(
                f"Brave Search request failed (HTTP {status})."
                if status
                else "Brave Search request could not complete.",
                status,
                retry_after_seconds=error.retry_after_seconds,
            ) from None
        try:
            response = parse_config_json(raw.decode("utf-8-sig"))
        except (ValueError, RecursionError):
            raise BraveWebSearchError(
                f"Brave returned {status} with a non-JSON body.", status
            ) from None
        if not isinstance(response, Mapping):
            raise BraveWebSearchError(
                "Brave Search returned an invalid response.", status
            )
        echoed, web = response.get("query"), response.get("web")
        original = echoed.get("original") if isinstance(echoed, Mapping) else None
        return {
            "query": original if isinstance(original, str) else query,
            "results": _results(web.get("results")) if isinstance(web, Mapping) else [],
        }
