"""Python translation bond for the pinned Mozilla Bergamot WASM runtime."""

import asyncio
import json
import os
import shutil
from collections.abc import Awaitable, Callable
from contextlib import suppress
from importlib.resources import as_file, files
from math import inf
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import NotRequired, Protocol, TypedDict, cast

from molecule_api.ai_translation import (
    LanguageType,
    SupportedLanguage,
    TranslateParams,
    TranslationResult,
    TranslationUsage,
)
from molecule_api.http_client import HttpError, HttpRequestOptions, HttpResponse

BERGAMOT_NPM_PACKAGE = "@molecule/api-ai-translation-bergamot"
BERGAMOT_NPM_VERSION = "1.1.3"
_REPLY_LIMIT = 32 * 1024 * 1024
_PASSTHROUGH = (
    "PATH",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
)


class BergamotModelFiles(TypedDict):
    model: str
    lex: str
    vocab: NotRequired[str]
    srcvocab: NotRequired[str]
    trgvocab: NotRequired[str]


BergamotModelSpec = TypedDict(
    "BergamotModelSpec",
    {"key": str, "from": str, "to": str, "files": BergamotModelFiles},
)


class BergamotRequest(TypedDict):
    models: list[BergamotModelSpec]
    texts: list[str]
    html: bool


class BergamotEngine(Protocol):
    async def translate(self, request: BergamotRequest) -> list[str]: ...
    async def close(self) -> None: ...


type BergamotFetch = Callable[[str, HttpRequestOptions], Awaitable[HttpResponse]]


class BergamotTranslationError(RuntimeError):
    def __init__(
        self,
        code: str,
        *,
        source_lang: str | None = None,
        target_lang: str | None = None,
    ) -> None:
        messages = {
            "UNSUPPORTED_LANGUAGE_PAIR": "Bergamot has no model for this language pair",
            "BERGAMOT_START_FAILED": "Bergamot could not start. Check Node.js and the pinned runtime package.",
            "BERGAMOT_RUNTIME_ERROR": "The Bergamot runtime could not complete this request",
        }
        super().__init__(messages[code])
        self.code = code
        self.source_lang = source_lang
        self.target_lang = target_lang


class BergamotTranslation:
    name = "bergamot"

    def __init__(
        self,
        *,
        node_packages: str | Path | None = None,
        cache_dir: str | Path | None = None,
        workers: int | None = None,
        max_loaded_pairs: int | None = None,
        records_url: str | None = None,
        attachments_url: str | None = None,
        records_max_age_ms: float | None = None,
        wasm_path: str | Path | None = None,
        glue_path: str | Path | None = None,
        engine: BergamotEngine | None = None,
        fetch: BergamotFetch | None = None,
        timeout: float = 300,
    ) -> None:
        if (wasm_path is None) != (glue_path is None):
            raise ValueError(
                "Bergamot requires both the WASM file and the matching glue file"
            )
        if not 0 < timeout < inf:
            raise ValueError("The Bergamot request timeout must be positive and finite")
        self._packages = node_packages
        self._timeout = timeout
        self._engine = engine
        self._engine_active = False
        self._fetch = fetch
        self._downloads: TemporaryDirectory | None = None
        self._config: dict[str, str | float | bool] = {
            "usePythonEngine": engine is not None,
            "usePythonFetch": fetch is not None,
        }
        for name, value in {
            "cacheDir": cache_dir,
            "recordsUrl": records_url,
            "attachmentsUrl": attachments_url,
            "wasmPath": wasm_path,
            "gluePath": glue_path,
            "workers": workers,
            "maxLoadedPairs": max_loaded_pairs,
            "recordsMaxAgeMs": records_max_age_ms,
        }.items():
            if value is not None:
                self._config[name] = str(value) if isinstance(value, Path) else value
        self._process: asyncio.subprocess.Process | None = None
        self._lock = asyncio.Lock()

    def _module(self) -> Path:
        directory = self._packages or os.getenv("BERGAMOT_NODE_PACKAGES")
        if directory:
            return (
                Path(directory).expanduser().resolve()
                / "node_modules"
                / BERGAMOT_NPM_PACKAGE
            )
        for parent in (Path.cwd(), *Path.cwd().parents):
            module = parent / "node_modules" / BERGAMOT_NPM_PACKAGE
            if (module / "package.json").is_file():
                return module
        raise BergamotTranslationError("BERGAMOT_START_FAILED")

    async def _start(self) -> asyncio.subprocess.Process:
        process = self._process
        if process is not None and process.returncode is None:
            return process
        executable = shutil.which("node")
        if executable is None:
            raise BergamotTranslationError("BERGAMOT_START_FAILED")
        environment = {
            name: value
            for name in _PASSTHROUGH
            if (value := os.getenv(name)) is not None
        }
        environment.update({"NODE_USE_ENV_PROXY": "1", "TZ": "UTC"})
        config = {
            "cacheDir": os.getenv("BERGAMOT_CACHE_DIR")
            or str(Path.home() / ".cache/molecule/bergamot"),
            **self._config,
        }
        if workers := os.getenv("BERGAMOT_WORKERS"):
            try:
                config.setdefault("workers", max(1, int(workers)))
            except ValueError:
                pass
        program = files("molecule_api.bonds").joinpath("bergamot_worker.mjs")
        with as_file(program) as resource:
            self._process = await asyncio.create_subprocess_exec(
                executable,
                str(resource),
                str(self._module()),
                json.dumps(config),
                env=environment,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                limit=_REPLY_LIMIT,
            )
            if not self._process.stdout:
                raise BergamotTranslationError("BERGAMOT_START_FAILED")
            async with asyncio.timeout(30):
                if await self._process.stdout.readline() != b'{"ready":true}\n':
                    raise BergamotTranslationError("BERGAMOT_START_FAILED")
        self._engine_active = self._engine is not None
        return self._process

    async def _stop(self) -> None:
        if (process := self._process) is None:
            return
        self._process = None
        if process.stdin:
            process.stdin.close()
        if process.returncode is None:
            try:
                async with asyncio.timeout(3):
                    await process.wait()
            except TimeoutError:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
        if self._downloads is not None:
            self._downloads.cleanup()
            self._downloads = None

    async def close(self) -> None:
        async with self._lock:
            await self._stop()
            if self._engine_active and self._engine is not None:
                self._engine_active = False
                await self._engine.close()

    async def _download_model(self, fetch: BergamotFetch, url: str) -> object:
        try:
            response = await fetch(
                url, {"method": "GET", "responseType": "arraybuffer"}
            )
        except HttpError as error:
            if error.response is None:
                raise
            response = error.response
        status = response["status"]
        if not 200 <= status < 300 or status in (204, 205):
            return {"status": status}
        content = response["data"]
        if not isinstance(content, bytes):
            raise TypeError("A Bergamot download must return bytes")
        if self._downloads is None:
            self._downloads = TemporaryDirectory(prefix="molecule-bergamot-")
        with NamedTemporaryFile(dir=self._downloads.name, delete=False) as staged:
            staged.write(content)
            return {"status": status, "bodyFile": staged.name}

    async def _callback_response(
        self, callback: dict[str, object]
    ) -> dict[str, object]:
        method = callback.get("method")
        callback_id = callback["id"]
        try:
            if method == "translate" and self._engine is not None:
                result = await self._engine.translate(
                    cast(BergamotRequest, callback["value"])
                )
            elif method == "fetch" and self._fetch is not None:
                result = await self._download_model(
                    self._fetch, cast(str, callback["value"])
                )
            else:
                raise ValueError("Unknown Bergamot callback")
            return {"callbackId": callback_id, "result": result}
        except Exception:  # noqa: BLE001 - callbacks may include private transport data in errors
            return {"callbackId": callback_id, "failed": True}

    async def _read_result(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> dict[str, object]:
        while True:
            response = json.loads(await reader.readline())
            if not isinstance(response, dict):
                raise BergamotTranslationError("BERGAMOT_RUNTIME_ERROR")
            if "callback" not in response:
                return response
            reply = await self._callback_response(response["callback"])
            writer.write(json.dumps(reply, ensure_ascii=True).encode() + b"\n")
            await writer.drain()

    async def _call(self, operation: str, **values: object) -> object:
        request = json.dumps(
            {"operation": operation, **values}, ensure_ascii=True, separators=(",", ":")
        ).encode()
        if len(request) > _REPLY_LIMIT:
            raise ValueError("Bergamot request exceeds the runtime message limit")
        async with self._lock:
            try:
                async with asyncio.timeout(self._timeout):
                    process = await self._start()
                    if process.stdin is None or process.stdout is None:
                        raise BergamotTranslationError("BERGAMOT_START_FAILED")
                    process.stdin.write(request + b"\n")
                    await process.stdin.drain()
                    response = await self._read_result(process.stdout, process.stdin)
            except (ValueError, OSError, TimeoutError):
                await self._stop()
                raise BergamotTranslationError("BERGAMOT_RUNTIME_ERROR") from None
            except BaseException:
                await self._stop()
                raise
            if response.get("error") in {
                "UNSUPPORTED_LANGUAGE_PAIR",
                "BERGAMOT_RUNTIME_ERROR",
            }:
                raise BergamotTranslationError(
                    cast(str, response["error"]),
                    source_lang=cast(str | None, response.get("sourceLang")),
                    target_lang=cast(str | None, response.get("targetLang")),
                )
            if "result" not in response:
                raise BergamotTranslationError("BERGAMOT_RUNTIME_ERROR")
            return response["result"]

    async def translate(self, params: TranslateParams) -> TranslationResult:
        return cast(TranslationResult, await self._call("translate", params=params))

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        return cast(
            list[SupportedLanguage],
            await self._call("languages", type=type or "source"),
        )

    async def get_usage(self) -> TranslationUsage:
        result = cast(dict[str, int], await self._call("usage"))
        return {"characterCount": result["characterCount"], "characterLimit": inf}
