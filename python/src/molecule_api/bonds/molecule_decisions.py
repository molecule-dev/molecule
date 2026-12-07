"""Decision requests through the Molecule hosted services broker."""

import asyncio
from collections.abc import Mapping
from typing import cast

from molecule_api.ai_decisions import DecideInput, DecideResult
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.bonds.systemone_decisions import with_signal

DECISIONS_SERVICE_LIMITS = {
    "maxStateChars": 100_000,
    "maxStateJsonBytes": 200_000,
    "maxQuestions": 10,
    "maxImages": 3,
    "maxImageBytes": 2 * 1024 * 1024,
}


class MoleculeDecisions:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 30_000,
    ) -> None:
        self._timeout = timeout_ms / 1000
        self._service = HostedMoleculeClient(
            "ai-decisions",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints={
                401: "The project API key needs the broker or broker:ai-decisions scope.",
                402: "The Molecule project has used its included hosted decisions allowance.",
                413: "This request exceeds the hosted decisions input limits.",
                429: "The Molecule project is sending too many hosted decisions requests.",
                503: "Molecule hosted decisions are temporarily unavailable.",
            },
        )

    async def decide(self, input: DecideInput) -> DecideResult:
        questions = input.get("questions", {})
        if not questions:
            raise MoleculeServiceError(
                "Hosted decisions require at least one question.",
                400,
                "hostedServices.error.invalidInput",
            )
        state = input.get("state")
        max_chars = DECISIONS_SERVICE_LIMITS["maxStateChars"]
        if len(questions) > DECISIONS_SERVICE_LIMITS["maxQuestions"] or (
            isinstance(state, str)
            and len(state.encode("utf-16-le", errors="surrogatepass")) // 2 > max_chars
        ):
            raise MoleculeServiceError(
                "The state or question count exceeds the hosted decisions input limit.",
                413,
                "hostedServices.error.inputTooLarge",
            )
        body: dict[str, object] = {"questions": questions}
        if "state" in input:
            body["state"] = state
        for option in ("images", "minConfidence"):
            if option in input:
                body[option] = input[option]

        async def send() -> Mapping[str, object]:
            return await self._service.post("decide", body)

        async with asyncio.timeout(self._timeout):
            response = await with_signal(send, input.get("signal"))
        if not isinstance(response.get("answers"), Mapping):
            raise MoleculeServiceError(
                "The hosted AI decisions response did not contain an answers object.",
                502,
            )
        return cast(DecideResult, dict(response))
