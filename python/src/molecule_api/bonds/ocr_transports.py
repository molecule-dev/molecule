"""Native Tesseract, AWS Textract, and hosted image recognition."""

import asyncio
import csv
import io
import os
import re
from base64 import b64encode
from collections.abc import Mapping
from contextlib import suppress
from pathlib import Path
from statistics import mean
from tempfile import TemporaryDirectory
from typing import Any, TypedDict, cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.ocr import OcrInput, OcrOptions, OcrResult, single_page
from molecule_api.secrets import SecretDefinition

OCR_SERVICE_LIMITS = {"maxImageBytes": 8 * 1024 * 1024}
OCR_IMAGE_TYPES = ("image/png", "image/jpeg", "image/webp", "image/gif")
_TEXTRACT_TYPES = frozenset({"image/png", "image/jpeg", "image/jpg"})
_LANGUAGE = re.compile(r"[A-Za-z0-9_]+(?:[+-][A-Za-z0-9_]+)*")


class TesseractOCR:
    name = "tesseract"

    def __init__(
        self,
        *,
        language: str = "eng",
        lang_path: str | None = None,
        executable: str = "tesseract",
        timeout: float = 120,
    ) -> None:
        self._language, self._lang_path = language, lang_path
        self._executable, self._timeout = executable, timeout
        self._processes: set[asyncio.subprocess.Process] = set()
        self._generation = 0

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        language = (options or {}).get("language", self._language)
        if not isinstance(language, str) or not _LANGUAGE.fullmatch(language):
            raise ValueError("Use a Tesseract traineddata code such as eng or eng+deu")
        generation = self._generation
        with TemporaryDirectory(prefix="molecule-ocr-") as directory:
            output = Path(directory) / "recognition"
            args = [
                self._executable,
                "stdin",
                str(output),
                "--oem",
                "1",
                "-l",
                language,
                "-c",
                "tessedit_create_txt=1",
            ]
            if self._lang_path:
                args.extend(("--tessdata-dir", self._lang_path))
            args.append("tsv")
            process = await asyncio.create_subprocess_exec(
                *args,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            self._processes.add(process)
            try:
                if generation != self._generation:
                    raise RuntimeError("Tesseract recognition was disposed")
                await asyncio.wait_for(
                    process.communicate(data["data"]), timeout=self._timeout
                )
                if process.returncode != 0:
                    raise RuntimeError("Tesseract could not recognize the image")
                text = output.with_suffix(".txt").read_text(encoding="utf-8")
                table = output.with_suffix(".tsv").read_text(encoding="utf-8")
                confidence = [
                    score
                    for row in csv.DictReader(io.StringIO(table), delimiter="\t")
                    if row["level"] == "5" and (score := float(row["conf"])) >= 0
                ]
                return single_page(text, mean(confidence) / 100 if confidence else None)
            finally:
                self._processes.discard(process)
                if process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await process.wait()

    async def dispose(self) -> None:
        self._generation += 1
        active = tuple(self._processes)
        for process in active:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
        await asyncio.gather(*(process.wait() for process in active))

    async def close(self) -> None:
        await self.dispose()


class AwsCredentials(TypedDict, total=False):
    accessKeyId: str
    secretAccessKey: str
    sessionToken: str


class TextractOCR:
    name = "textract"
    secret_definitions = (
        SecretDefinition("AWS_ACCESS_KEY_ID", "AWS access key ID."),
        SecretDefinition("AWS_SECRET_ACCESS_KEY", "AWS secret access key."),
        SecretDefinition(
            "AWS_TEXTRACT_REGION", "Optional Textract region override.", required=False
        ),
    )

    def __init__(
        self,
        *,
        region: str | None = None,
        endpoint: str | None = None,
        credentials: AwsCredentials | None = None,
        timeout: float = 30,
    ) -> None:
        self._region, self._endpoint = region, endpoint
        self._credentials = credentials
        self._timeout = timeout
        self._client: Any = None
        self._lock = asyncio.Lock()

    def _open(self) -> Any:
        import boto3
        from botocore.config import Config

        region = (
            self._region
            or os.getenv("AWS_TEXTRACT_REGION")
            or os.getenv("AWS_REGION")
            or "us-east-1"
        )
        init: dict[str, object] = {
            "region_name": region,
            "endpoint_url": self._endpoint or os.getenv("AWS_TEXTRACT_ENDPOINT"),
            "config": Config(connect_timeout=self._timeout, read_timeout=self._timeout),
        }
        if self._credentials:
            init.update(
                {
                    "aws_access_key_id": self._credentials.get("accessKeyId"),
                    "aws_secret_access_key": self._credentials.get("secretAccessKey"),
                    "aws_session_token": self._credentials.get("sessionToken"),
                }
            )
        return boto3.client("textract", **init)

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        if data["mimeType"] not in _TEXTRACT_TYPES:
            raise ValueError("AWS Textract accepts PNG or JPEG image bytes")
        if len(data["data"]) > 5 * 1024 * 1024:
            raise ValueError("AWS Textract accepts up to 5 MB per image")
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            async with self._lock:
                if self._client is None:
                    self._client = await asyncio.to_thread(self._open)
                client = self._client
            result = await asyncio.to_thread(
                client.detect_document_text,
                Document={"Bytes": bytes(data["data"])},
            )
        except (BotoCoreError, ClientError):
            raise RuntimeError("AWS Textract recognition failed") from None
        lines = [
            row
            for row in result.get("Blocks", [])
            if isinstance(row, Mapping) and row.get("BlockType") == "LINE"
        ]
        text = "\n".join(str(row.get("Text", "")) for row in lines)
        confidence = [
            score
            for row in lines
            if isinstance(score := row.get("Confidence"), (int, float))
        ]
        return single_page(text, mean(confidence) / 100 if confidence else None)

    async def close(self) -> None:
        async with self._lock:
            if self._client is not None:
                await asyncio.to_thread(self._client.close)
                self._client = None


_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:ocr scope.",
    402: "The project's included OCR allowance is exhausted.",
    413: "OCR images are limited to 8 MB per request.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The OCR service is temporarily unavailable.",
}


class MoleculeOCR:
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
            "ocr",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
        )

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        image = data["data"]
        if len(image) > OCR_SERVICE_LIMITS["maxImageBytes"]:
            raise MoleculeServiceError(
                _HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        body = {"image": b64encode(image).decode("ascii"), "mimeType": data["mimeType"]}
        if language := (options or {}).get("language"):
            body["language"] = language
        response = await self._client.post("recognize", body)
        if not isinstance(response.get("text"), str) or not isinstance(
            response.get("pages"), list
        ):
            raise MoleculeServiceError(
                "The service returned an invalid OCR result.",
                502,
                "hostedServices.error.invalidResponse",
            )
        return cast(OcrResult, response)
