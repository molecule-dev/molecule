"""Molecule's hosted summarization request, limits, and normalized errors."""

import asyncio
from collections.abc import Mapping
from typing import cast

from molecule_api.ai_text_tasks import SummarizeInput, SummarizeResult
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)

SUMMARIZATION_SERVICE_LIMITS = {
    "maxTextChars": 100_000,
    "maxWords": 500,
    "maxLength": 1000,
    "maxSentences": 10,
    "maxAttempts": 5,
    "maxFocusChars": 2000,
}
_INVALID_INPUT = "hostedServices.error.invalidInput"
_INVALID_RESPONSE = "hostedServices.error.invalidResponse"
_FORMATS = ("paragraph", "bullets", "tldr")
_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.",
    402: "The project's included summarization allowance is exhausted.",
    413: "Summarization input exceeds the 100,000 character limit.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The summarization service is temporarily unavailable.",
}


def _length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _payload(data: Mapping[str, object]) -> dict[str, object]:
    text = data.get("text")
    if not isinstance(text, str) or not text:
        raise MoleculeServiceError(
            '"text" must be non-empty text.', 400, _INVALID_INPUT
        )
    limits = SUMMARIZATION_SERVICE_LIMITS
    length = _length(text)
    if length > limits["maxTextChars"]:
        raise MoleculeServiceError(
            f"The text is {length} characters; the limit is {limits['maxTextChars']}. {_HINTS[413]}",
            413, "hostedServices.error.inputTooLarge",
        )
    output: dict[str, object] = {"text": text}
    for field, maximum in (
        ("maxWords", limits["maxWords"]),
        ("maxLength", limits["maxLength"]),
        ("sentences", limits["maxSentences"]),
        ("attempts", limits["maxAttempts"]),
    ):
        if field not in data:
            continue
        raw = data[field]
        if type(raw) is float and raw.is_integer():
            raw = int(raw)
        if type(raw) is not int:
            raise MoleculeServiceError(
                f'"{field}" must be an integer.', 400, _INVALID_INPUT
            )
        if not 1 <= raw <= maximum:
            raise MoleculeServiceError(
                f'"{field}" must be between 1 and {maximum}.', 400, _INVALID_INPUT
            )
        output[field] = raw
    if "focus" in data:
        focus = data["focus"]
        if not isinstance(focus, str) or _length(focus) > limits["maxFocusChars"]:
            raise MoleculeServiceError(
                f'"focus" must be text of up to {limits["maxFocusChars"]} characters.',
                400, _INVALID_INPUT,
            )
        output["focus"] = focus
    if "format" in data:
        if data["format"] not in _FORMATS:
            raise MoleculeServiceError(
                f'"format" must be one of: {", ".join(_FORMATS)}.', 400, _INVALID_INPUT
            )
        output["format"] = data["format"]
    return output


class MoleculeSummarization:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        api_key: str | None = None,
        *,
        services_url: str | None = None,
        timeout_ms: float = 60_000,
    ) -> None:
        self._client = HostedMoleculeClient(
            "summarization",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys={_INVALID_RESPONSE, "hostedServices.error.allowance"},
        )

    async def summarize(self, data: SummarizeInput) -> SummarizeResult:
        body = _payload(data)
        signal = data.get("signal")
        if signal is None:
            response = await self._client.post("summarize", body)
        else:
            if signal.is_set():
                raise asyncio.CancelledError
            request = asyncio.create_task(self._client.post("summarize", body))
            cancelled = asyncio.create_task(signal.wait())
            try:
                await asyncio.wait(
                    (request, cancelled), return_when=asyncio.FIRST_COMPLETED
                )
                if cancelled.done():
                    raise asyncio.CancelledError
                response = await request
            finally:
                request.cancel()
                cancelled.cancel()
                await asyncio.gather(request, cancelled, return_exceptions=True)
        if not isinstance(response.get("summary"), str):
            raise MoleculeServiceError(
                "The service returned no summary text.", 502, _INVALID_RESPONSE
            )
        return cast(SummarizeResult, response)
