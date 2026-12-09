"""Molecule hosted HTML extraction and browser-backed page reading."""

from typing import cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.web_content import (
    WebContentOptions,
    WebContentResult,
    WebContentSource,
    WebContentTooLarge,
    validate_options,
    validate_source,
)

_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:web-content scope.",
    402: "The project's web content allowance is exhausted.",
    413: "The document exceeded the hosted web content limit.",
    429: "The project exceeded its web content request rate limit.",
    503: "The hosted web content service is temporarily unavailable.",
}


class MoleculeWebContent:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 60_000,
    ) -> None:
        self._service = HostedMoleculeClient(
            "web-content",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys=("hostedServices.error.upstreamFailed",),
        )

    async def _read(
        self,
        source: WebContentSource,
        options: WebContentOptions | None,
        *,
        fetch: bool,
    ) -> WebContentResult:
        try:
            plan = validate_source(source, fetch=fetch, hosted=True)
            settings = validate_options(options)
        except WebContentTooLarge as error:
            raise MoleculeServiceError(
                str(error), 413, "hostedServices.error.inputTooLarge"
            ) from None
        except (TypeError, ValueError) as error:
            raise MoleculeServiceError(
                str(error), 400, "hostedServices.error.invalidInput"
            ) from None
        operation = "fetch" if fetch else "extract"
        payload: dict[str, object] = (
            {"url": plan["url"]} if fetch else {"html": plan["html"]}
        )
        if not fetch and "baseUrl" in plan:
            payload["baseUrl"] = plan["baseUrl"]
        if options is not None:
            payload["options"] = settings
        response = await self._service.post(operation, payload)
        if not isinstance(response.get("content"), str):
            raise MoleculeServiceError(
                "The hosted service returned no readable content.",
                502,
                "hostedServices.error.upstreamFailed",
            )
        return cast(WebContentResult, response)

    async def fetch(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        return await self._read(source, options, fetch=True)

    async def extract(
        self, source: WebContentSource, options: WebContentOptions | None = None
    ) -> WebContentResult:
        return await self._read(source, options, fetch=False)
