"""Native Tesseract, AWS Textract, and hosted image recognition."""

import asyncio
import csv
import gzip as gzip_format
import io
import os
import re
from base64 import b64encode
from collections.abc import Mapping
from contextlib import suppress
from pathlib import Path
from statistics import mean
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any, TypedDict, cast
from urllib.parse import unquote, urlsplit

import httpx

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.bonds.tesseract_wasm import TesseractWasm
from molecule_api.ocr import OcrInput, OcrOptions, OcrResult, single_page
from molecule_api.secrets import SecretDefinition

OCR_SERVICE_LIMITS = {"maxImageBytes": 8 * 1024 * 1024}
OCR_IMAGE_TYPES = ("image/png", "image/jpeg", "image/webp", "image/gif")
_TEXTRACT_TYPES = frozenset({"image/png", "image/jpeg", "image/jpg"})
_LANGUAGE = re.compile(r"[A-Za-z0-9_]+(?:[+-][A-Za-z0-9_]+)*")
_MAX_MODEL_BYTES = 64 * 1024 * 1024


class TesseractOCR:
    name = "tesseract"

    def __init__(
        self,
        *,
        language: str = "eng",
        lang_path: str | None = None,
        cache_path: str | None = None,
        gzip: bool = True,
        executable: str = "tesseract",
        timeout: float = 120,
        node_packages: str | Path | None = None,
    ) -> None:
        self._language = language
        source = urlsplit(lang_path) if lang_path else None
        if source and (
            source.username or source.password or source.query or source.fragment
        ):
            raise ValueError(
                "Tesseract model sources cannot contain credentials, queries or fragments"
            )
        if (
            source
            and source.scheme == "file"
            and source.netloc not in ("", "localhost")
        ):
            raise ValueError("Tesseract file sources must use a local path")
        self._remote = (
            lang_path.rstrip("/")
            if source and source.scheme in ("http", "https")
            else None
        )
        self._local = (
            Path(
                unquote(source.path)
                if source and source.scheme == "file"
                else lang_path
            )
            if lang_path and self._remote is None
            else None
        )
        self._gzip = gzip
        cache_path = cache_path or os.getenv("TESSERACT_CACHE_DIR")
        self._cache = Path(cache_path) if cache_path else None
        packages = node_packages or os.getenv("TESSERACT_NODE_PACKAGES")
        self._wasm = TesseractWasm(packages, self._cache, timeout) if packages else None
        self._temp_cache: TemporaryDirectory[str] | None = None
        self._cache_lock = asyncio.Lock()
        self._executable, self._timeout = executable, timeout
        self._processes: set[asyncio.subprocess.Process] = set()
        self._generation = 0

    async def _model_bytes(self, name: str) -> bytes:
        suffix = f"{name}.traineddata"
        if self._remote is None:
            assert self._local is not None
            location = self._local / suffix
            compressed = self._gzip and not location.is_file()
            if compressed:
                location = location.with_suffix(".traineddata.gz")

            def read_model() -> bytes:
                with location.open("rb") as model:
                    return model.read(_MAX_MODEL_BYTES + 1)

            payload = await asyncio.to_thread(read_model)
        else:
            compressed = self._gzip
            filename = suffix + (".gz" if compressed else "")
            endpoint = PrivateEndpoint(self._timeout)
            try:
                async with (
                    asyncio.timeout(self._timeout),
                    endpoint.stream(
                        "GET", f"{self._remote}/{filename}", None, {}
                    ) as response,
                ):
                    if not response.is_success:
                        raise RuntimeError("Tesseract could not load its traineddata")
                    buffered = bytearray()
                    async for chunk in response.aiter_raw():
                        buffered.extend(chunk)
                        if len(buffered) > _MAX_MODEL_BYTES:
                            break
                    payload = bytes(buffered)
            except (httpx.HTTPError, httpx.InvalidURL, TimeoutError):
                raise RuntimeError("Tesseract could not load its traineddata") from None
            finally:
                await endpoint.close()
        if len(payload) > _MAX_MODEL_BYTES:
            raise ValueError("Tesseract traineddata exceeds the model size limit")
        if compressed:
            with gzip_format.GzipFile(fileobj=io.BytesIO(payload)) as model:
                payload = await asyncio.to_thread(model.read, _MAX_MODEL_BYTES + 1)
        if not payload or len(payload) > _MAX_MODEL_BYTES:
            raise ValueError(
                "Tesseract traineddata is empty or exceeds the model size limit"
            )
        return payload

    async def _model_path(self, languages: str) -> Path | None:
        if self._local is None and self._remote is None:
            return self._cache
        names = languages.split("+")
        if (
            self._cache is None
            and self._local is not None
            and all((self._local / f"{name}.traineddata").is_file() for name in names)
        ):
            return self._local
        async with self._cache_lock:
            if self._cache is not None:
                directory = self._cache
            else:
                if self._temp_cache is None:
                    self._temp_cache = TemporaryDirectory(prefix="molecule-tessdata-")
                directory = Path(self._temp_cache.name)
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            for name in names:
                model = directory / f"{name}.traineddata"
                if model.is_file():
                    continue
                payload = await self._model_bytes(name)

                def save_model(data: bytes = payload, target: Path = model) -> None:
                    with NamedTemporaryFile(dir=directory, delete=False) as handle:
                        staged = Path(handle.name)
                        try:
                            handle.write(data)
                            handle.close()
                            staged.replace(target)
                        finally:
                            staged.unlink(missing_ok=True)

                write = asyncio.create_task(asyncio.to_thread(save_model))
                try:
                    await asyncio.shield(write)
                except asyncio.CancelledError:
                    await asyncio.gather(write, return_exceptions=True)
                    raise
            return directory

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        language = (options or {}).get("language", self._language)
        if not isinstance(language, str) or not _LANGUAGE.fullmatch(language):
            raise ValueError("Use a Tesseract traineddata code such as eng or eng+deu")
        generation = self._generation
        model_path = (
            None
            if self._wasm is not None and self._local is None and self._remote is None
            else await self._model_path(language)
        )
        if generation != self._generation:
            raise RuntimeError("Tesseract recognition was disposed")
        if self._wasm is not None:
            return await self._wasm.recognize(data, language, model_path)
        with TemporaryDirectory(prefix="molecule-ocr-") as directory:
            output = Path(directory) / "recognition"
            args = [
                self._executable,
                "stdin",
                str(output),
                "--oem",
                "1",
                "--psm",
                "6",
                "-l",
                language,
                "-c",
                "tessedit_create_txt=1",
                "-c",
                "tessedit_create_tsv=1",
            ]
            if model_path is not None:
                args.extend(("--tessdata-dir", str(model_path)))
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
                # The original uses Tesseract's integer MeanTextConf API.
                confidence = [
                    int(score)
                    for row in csv.DictReader(io.StringIO(table), delimiter="\t")
                    if row["level"] == "5" and (score := float(row["conf"])) >= 0
                ]
                score = sum(confidence) // len(confidence) if confidence else 0
                return single_page(text, score / 100)
            finally:
                self._processes.discard(process)
                if process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await process.wait()

    async def dispose(self) -> None:
        self._generation += 1
        if self._wasm is not None:
            await self._wasm.dispose()
        active = tuple(self._processes)
        for process in active:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
        await asyncio.gather(*(process.wait() for process in active))

    async def close(self) -> None:
        await self.dispose()
        async with self._cache_lock:
            if self._temp_cache is not None:
                self._temp_cache.cleanup()
                self._temp_cache = None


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
    401: 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:ocr" scope, and not revoked.',
    402: "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another OCR provider.",
    413: "Images are limited to 8 MB per recognition.",
    429: "Too many requests for this project right now. Slow down and retry.",
    503: "molecule.dev has paused this service briefly. Retry after the Retry-After delay.",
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
            error_keys={
                "broker.error.capacityPaused",
                "hostedServices.error.invalidResponse",
            },
        )

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        image = data["data"]
        if len(image) > OCR_SERVICE_LIMITS["maxImageBytes"]:
            raise MoleculeServiceError(
                f"The image is {len(image)} bytes. {_HINTS[413]}",
                413,
                "hostedServices.error.inputTooLarge",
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
