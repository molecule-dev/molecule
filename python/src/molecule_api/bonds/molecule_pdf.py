"""Render, merge, and watermark documents through Molecule's hosted PDF service."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections.abc import Mapping, Sequence
from typing import TypedDict, cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.bonds.pdf_document import PDFInspection
from molecule_api.pdf import PDFOptions, WatermarkOptions

PDF_SERVICE_LIMITS = {
    "maxHtmlChars": 2_000_000,
    "maxDocumentBytes": 8 * 1024 * 1024,
    "maxMergeInputs": 20,
    "maxMergeTotalBytes": 24 * 1024 * 1024,
    "maxWatermarkTextChars": 200,
}
_INVALID = "hostedServices.error.invalidInput"
_TOO_LARGE = "hostedServices.error.inputTooLarge"
_HINTS = {
    401: 'Check MOLECULE_API_KEY for the "broker" or "broker:pdf" scope.',
    402: "The project has used its included PDF allowance.",
    413: "HTML is limited to 2,000,000 characters, documents to 8 MB, and merges to 20 documents.",
    429: "Too many PDF requests for this project. Slow down and retry.",
    503: "The hosted PDF service is temporarily unavailable. Retry after the indicated delay.",
}


class PdfResult(TypedDict):
    data: str
    mimeType: str
    pageCount: int
    bytes: int


def _count_text(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _base64(data: bytes) -> str:
    return b64encode(data).decode("ascii")


def _decode(result: PdfResult) -> bytes:
    try:
        return b64decode(result["data"], validate=True)
    except (Base64Error, ValueError):
        raise MoleculeServiceError("The hosted PDF response is invalid.", 502) from None


def _document(data: bytes) -> None:
    if not isinstance(data, bytes) or not data:
        raise MoleculeServiceError("Expected non-empty PDF bytes.", 400, _INVALID)
    if len(data) > PDF_SERVICE_LIMITS["maxDocumentBytes"]:
        raise MoleculeServiceError(
            "A PDF document exceeds the 8 MB limit.", 413, _TOO_LARGE
        )


class MoleculePDF(PDFInspection):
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
            "pdf",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            max_bytes=34 * 1024 * 1024,
        )

    async def _request(self, operation: str, body: Mapping[str, object]) -> PdfResult:
        result = await self._client.post(operation, body)
        if (
            not isinstance(result.get("data"), str)
            or result.get("mimeType") != "application/pdf"
            or type(result.get("pageCount")) is not int
            or type(result.get("bytes")) is not int
        ):
            raise MoleculeServiceError("The hosted PDF response is invalid.", 502)
        return cast(PdfResult, dict(result))

    async def render(self, html: str, options: PDFOptions | None = None) -> PdfResult:
        if not isinstance(html, str) or not html:
            raise MoleculeServiceError('"html" must be non-empty text.', 400, _INVALID)
        if _count_text(html) > PDF_SERVICE_LIMITS["maxHtmlChars"]:
            raise MoleculeServiceError(
                "HTML is over the 2,000,000 character limit.", 413, _TOO_LARGE
            )
        body: dict[str, object] = {"html": html}
        if options is not None:
            body["options"] = options
        return await self._request("from-html", body)

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        return _decode(await self.render(html, options))

    async def from_template(
        self,
        template: str,
        data: Mapping[str, object],
        options: PDFOptions | None = None,
    ) -> bytes:
        raise MoleculeServiceError(
            "Build the HTML by escaping each interpolated value, then call from_html().",
            400,
            _INVALID,
        )

    async def merge(self, pdfs: Sequence[bytes]) -> bytes:
        if not isinstance(pdfs, (list, tuple)) or not pdfs:
            raise MoleculeServiceError(
                '"pdfs" must be a non-empty array of PDF buffers.', 400, _INVALID
            )
        if len(pdfs) > PDF_SERVICE_LIMITS["maxMergeInputs"]:
            raise MoleculeServiceError(
                "Merges accept at most 20 documents.", 413, _TOO_LARGE
            )
        for document in pdfs:
            _document(document)
        if sum(map(len, pdfs)) > PDF_SERVICE_LIMITS["maxMergeTotalBytes"]:
            raise MoleculeServiceError(
                "The PDF merge exceeds the 24 MB limit.", 413, _TOO_LARGE
            )
        return _decode(
            await self._request("merge", {"pdfs": [_base64(pdf) for pdf in pdfs]})
        )

    async def add_watermark(
        self, pdf: bytes, text: str, options: WatermarkOptions | None = None
    ) -> bytes:
        _document(pdf)
        if (
            not isinstance(text, str)
            or not text.strip()
            or _count_text(text) > PDF_SERVICE_LIMITS["maxWatermarkTextChars"]
        ):
            raise MoleculeServiceError(
                '"text" must be 1-200 characters.', 400, _INVALID
            )
        body: dict[str, object] = {"pdf": _base64(pdf), "text": text}
        if options is not None:
            body["options"] = options
        return _decode(await self._request("watermark", body))
