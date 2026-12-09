"""Capture screenshots through Molecule's hosted service."""

from base64 import b64decode
from binascii import Error as Base64Error
from typing import TypedDict, cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.bonds.screenshot_capture import (
    MAX_RESULT_BYTES,
    ScreenshotInputError,
    plan_capture,
)
from molecule_api.screenshots import CaptureSource, ScreenshotOptions

_HINTS = {
    401: 'Check MOLECULE_API_KEY for the "broker" or "broker:screenshots" scope.',
    402: "The project has used its included screenshot allowance.",
    413: "The capture exceeds the hosted screenshot limits.",
    429: "Too many screenshot requests for this project. Slow down and retry.",
    503: "The hosted screenshot service is temporarily unavailable. Retry after the indicated delay.",
}


class ScreenshotResult(TypedDict):
    data: str
    mimeType: str
    width: int
    height: int
    bytes: int


class MoleculeScreenshots:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 60_000,
    ) -> None:
        self._client = HostedMoleculeClient(
            "screenshots",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            max_bytes=MAX_RESULT_BYTES * 4 // 3 + 4096,
        )

    async def capture_with_meta(
        self, source: CaptureSource, options: ScreenshotOptions | None = None
    ) -> ScreenshotResult:
        try:
            plan = plan_capture(source, options, hosted=True)
        except ScreenshotInputError as error:
            key = "inputTooLarge" if error.status == 413 else "invalidInput"
            raise MoleculeServiceError(
                str(error), error.status, f"hostedServices.error.{key}"
            ) from None
        body: dict[str, object] = (
            {"url": plan.url} if plan.url is not None else {"html": plan.html}
        )
        if options is not None:
            body["options"] = options
        result = await self._client.post("capture", body)
        if (
            not isinstance(result.get("data"), str)
            or result.get("mimeType") not in ("image/png", "image/jpeg")
            or any(
                type(result.get(key)) is not int for key in ("width", "height", "bytes")
            )
        ):
            raise MoleculeServiceError(
                "The hosted screenshot response is invalid.", 502
            )
        return cast(ScreenshotResult, dict(result))

    async def capture(
        self, source: CaptureSource, options: ScreenshotOptions | None = None
    ) -> bytes:
        result = await self.capture_with_meta(source, options)
        try:
            data = b64decode(result["data"], validate=True)
        except (Base64Error, ValueError):
            raise MoleculeServiceError(
                "The hosted screenshot response is invalid.", 502
            ) from None
        if len(data) != result["bytes"] or len(data) > MAX_RESULT_BYTES:
            raise MoleculeServiceError(
                "The hosted screenshot response is invalid.", 502
            )
        return data
