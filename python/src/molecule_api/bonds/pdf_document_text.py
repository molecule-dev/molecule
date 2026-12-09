"""Bounded local PDF text extraction and the hosted extraction wire contract."""

import asyncio
from base64 import b64encode
from collections.abc import Mapping
from contextlib import suppress
from io import BytesIO
from typing import cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.document_text import (
    DocumentTextInfo,
    DocumentTextInput,
    DocumentTextOptions,
    DocumentTextPage,
    DocumentTextResult,
)
from molecule_api.js_values import js_trim

DOCUMENT_TEXT_LIMITS = {
    "maxTextChars": 500_000,
    "maxPages": 500,
    "maxPasswordChars": 256,
}
DOCUMENT_TEXT_SERVICE_LIMITS = {**DOCUMENT_TEXT_LIMITS, "maxPdfBytes": 8 * 1024 * 1024}
_HINTS = {
    401: 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:pdf" scope, and not revoked.',
    402: "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or extract text in-process with @molecule/api-document-text-pdfjs.",
    413: "The document is limited to 8 MB and the returned text to 500,000 characters.",
    429: "Too many requests for this project right now. Slow down and retry.",
    503: "molecule.dev has paused this service briefly. Retry after the Retry-After delay.",
}
_METADATA = {
    "title": "/Title",
    "author": "/Author",
    "subject": "/Subject",
    "creator": "/Creator",
    "producer": "/Producer",
}


def _utf16(value: str) -> bytes:
    return value.encode("utf-16-le", errors="surrogatepass")


def _validated(
    data: DocumentTextInput,
    options: DocumentTextOptions | None,
    default_pages: int,
    *,
    max_pdf_bytes: int | None = None,
) -> tuple[bytes, str | None, int, bool]:
    if not isinstance(data, Mapping):
        raise TypeError('"data" must be non-empty PDF bytes.')
    incoming = data.get("data")
    if not isinstance(incoming, (bytes, bytearray, memoryview)) or not incoming:
        raise ValueError('"data" must be non-empty PDF bytes.')
    pdf = bytes(incoming)
    if max_pdf_bytes is not None and len(pdf) > max_pdf_bytes:
        raise MoleculeServiceError(
            f"The document is {len(pdf)} bytes; the limit is {max_pdf_bytes}.",
            413,
            "hostedServices.error.inputTooLarge",
        )
    password = data.get("password")
    if "password" in data:
        if not isinstance(password, str) or not password:
            raise ValueError('"password" must be non-empty text when given.')
        password_length = len(_utf16(password)) // 2
        limit = DOCUMENT_TEXT_LIMITS["maxPasswordChars"]
        if password_length > limit:
            raise ValueError(
                f'"password" is {password_length} characters; the limit is {limit}.'
            )
    if options is not None and not isinstance(options, Mapping):
        raise ValueError('"options" must be an object.')
    params = options or {}
    hosted = max_pdf_bytes is not None
    option_prefix = "options." if hosted else ""
    maximum = params.get("maxPages", default_pages)
    if maximum is None and not hosted:
        maximum = default_pages
    if (
        type(maximum) not in (int, float)
        or not 1 <= maximum <= DOCUMENT_TEXT_LIMITS["maxPages"]
        or int(maximum) != maximum
    ):
        raise ValueError(f'"{option_prefix}maxPages" must be an integer from 1 to 500.')
    include = params.get("includePages", True)
    if include is None and not hosted:
        include = True
    if not isinstance(include, bool):
        raise TypeError(f'"{option_prefix}includePages" must be a boolean.')
    return pdf, password, int(maximum), include


class LocalPDFDocumentText:
    name = "pdfjs"

    def __init__(
        self,
        *,
        max_text_chars: int = DOCUMENT_TEXT_LIMITS["maxTextChars"],
        max_pages: int = DOCUMENT_TEXT_LIMITS["maxPages"],
    ) -> None:
        if max_text_chars < 0:
            raise ValueError("max_text_chars cannot be negative")
        self._max_text_chars, self._max_pages = max_text_chars, max_pages

    def _parse(
        self,
        pdf: bytes,
        password: str | None,
        max_pages: int,
        include_pages: bool,
    ) -> DocumentTextResult:
        from pypdf import PdfReader
        from pypdf.errors import PdfReadError

        with BytesIO(pdf) as stream:
            try:
                reader = PdfReader(stream)
                if reader.is_encrypted and (
                    password is None or not reader.decrypt(password)
                ):
                    raise ValueError("The PDF requires a valid password")
                total = len(reader.pages)
                pages: list[DocumentTextPage] = [
                    {
                        "pageNumber": number + 1,
                        "text": reader.pages[number].extract_text().rstrip("\r\n"),
                    }
                    for number in range(min(total, max_pages))
                ]
            except PdfReadError:
                raise ValueError("The PDF document could not be read") from None
            info: DocumentTextInfo = {}
            with suppress(PdfReadError, ValueError, TypeError):
                info = self._info(reader.metadata)
        joined = "\n\n".join(page["text"] for page in pages)
        utf16 = _utf16(joined)
        cap = 2 * self._max_text_chars
        truncated = len(utf16) > cap
        returned = pages if include_pages else []
        result: DocumentTextResult = {
            "text": utf16[:cap].decode("utf-16-le", errors="surrogatepass")
            if truncated
            else joined,
            "pages": returned,
            "pageCount": total,
            "truncated": truncated,
            "pagesOmitted": total - len(returned),
        }
        if info:
            result["info"] = info
        return result

    @staticmethod
    def _info(metadata: Mapping[str, object] | None) -> DocumentTextInfo:
        values = {}
        for field, source in _METADATA.items():
            text = (
                metadata[source]
                if metadata is not None and source in metadata
                else None
            )
            if isinstance(text, str) and (trimmed := js_trim(text)):
                values[field] = _utf16(trimmed)[:4000].decode(
                    "utf-16-le", errors="surrogatepass"
                )
        return cast(DocumentTextInfo, values)

    async def extract(
        self,
        data: DocumentTextInput,
        options: DocumentTextOptions | None = None,
    ) -> DocumentTextResult:
        arguments = _validated(data, options, self._max_pages)
        return await asyncio.to_thread(self._parse, *arguments)


class MoleculeDocumentText:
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
            "pdf",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys={
                "broker.error.capacityPaused",
                "hostedServices.error.invalidResponse",
            },
        )

    async def extract(
        self,
        data: DocumentTextInput,
        options: DocumentTextOptions | None = None,
    ) -> DocumentTextResult:
        try:
            pdf, password, max_pages, include_pages = _validated(
                data,
                options,
                DOCUMENT_TEXT_LIMITS["maxPages"],
                max_pdf_bytes=DOCUMENT_TEXT_SERVICE_LIMITS["maxPdfBytes"],
            )
        except (TypeError, ValueError) as error:
            raise MoleculeServiceError(
                str(error),
                400,
                "hostedServices.error.invalidInput",
            ) from None
        body: dict[str, object] = {"pdf": b64encode(pdf).decode("ascii")}
        fields: dict[str, object] = {}
        if password is not None:
            fields["password"] = password
        if options is not None and "maxPages" in options:
            fields["maxPages"] = max_pages
        if options is not None and "includePages" in options:
            fields["includePages"] = include_pages
        if fields:
            body["options"] = fields
        response = await self._client.post("to-text", body)
        if (
            not isinstance(response.get("text"), str)
            or type(response.get("pageCount")) is not int
        ):
            raise MoleculeServiceError(
                "The service returned no extracted text.",
                502,
                "hostedServices.error.upstreamFailed",
            )
        return cast(DocumentTextResult, response)
