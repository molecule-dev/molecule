"""Molecule hosted web search provider."""

from typing import cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.web_search import MAX_QUERY_CHARS, WebSearchOptions, WebSearchResult

_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:web-search scope.",
    402: "The project's web search allowance is exhausted.",
    413: f"Queries are limited to {MAX_QUERY_CHARS} characters.",
    429: "The project exceeded its web search request rate limit.",
    503: "The hosted web search service is temporarily unavailable.",
}


class MoleculeWebSearch:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        self._service = HostedMoleculeClient(
            "web-search",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
        )

    async def search(
        self, query: str, options: WebSearchOptions | None = None
    ) -> WebSearchResult:
        if not isinstance(query, str) or not query.strip():
            raise MoleculeServiceError(
                '"query" must be non-empty text.',
                400,
                "hostedServices.error.invalidInput",
            )
        length = len(query.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > MAX_QUERY_CHARS:
            raise MoleculeServiceError(
                _HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        data: dict[str, object] = {"query": query}
        if options is not None:
            if "count" in options:
                data["count"] = options["count"]
            if options.get("country"):
                data["country"] = options["country"]
            if options.get("searchLang"):
                data["searchLang"] = options["searchLang"]
        response = await self._service.post("search", data)
        if not isinstance(response.get("query"), str) or not isinstance(
            response.get("results"), list
        ):
            raise MoleculeServiceError(
                "The hosted service returned an invalid search result.",
                502,
                "hostedServices.error.upstreamFailed",
            )
        return cast(WebSearchResult, response)
