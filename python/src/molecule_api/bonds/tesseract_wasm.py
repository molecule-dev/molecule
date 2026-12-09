"""Run the pinned Tesseract WASM worker for Python OCR applications."""

import asyncio
import json
import os
import shutil
from base64 import b64encode
from contextlib import suppress
from importlib.resources import as_file, files
from pathlib import Path

from molecule_api.ocr import OcrInput, OcrResult, single_page

TESSERACT_NPM_VERSION = "7.0.0"
_ENV = (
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


class TesseractWasm:
    def __init__(
        self, packages: str | Path, cache: Path | None, timeout: float
    ) -> None:
        self._packages = Path(packages).expanduser().resolve()
        self._cache = (
            (cache or Path.home() / ".cache" / "molecule" / "tesseract")
            .expanduser()
            .resolve()
        )
        self._timeout = timeout
        self._lock = asyncio.Lock()
        self._process: asyncio.subprocess.Process | None = None
        self._generation = 0

    async def _start(self) -> asyncio.subprocess.Process:
        if self._process is not None and self._process.returncode is None:
            return self._process
        node = shutil.which("node")
        if node is None:
            raise RuntimeError("Tesseract WASM requires Node.js")
        self._cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        env = {key: value for key in _ENV if (value := os.getenv(key)) is not None}
        env["NODE_USE_ENV_PROXY"] = "1"
        program = files("molecule_api.bonds").joinpath("tesseract_worker.mjs")
        with as_file(program) as resource:
            process = await asyncio.create_subprocess_exec(
                node,
                str(resource),
                str(self._packages),
                str(self._cache),
                TESSERACT_NPM_VERSION,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env=env,
                limit=32 * 1024 * 1024,
            )
        self._process = process
        return process

    async def _stop(self) -> None:
        process, self._process = self._process, None
        if process is None:
            return
        if process.stdin:
            process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), 2)
        except TimeoutError:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()

    async def dispose(self) -> None:
        self._generation += 1
        await self._stop()

    async def recognize(
        self, image: OcrInput, language: str, models: Path | None
    ) -> OcrResult:
        generation = self._generation
        async with self._lock:
            if generation != self._generation:
                raise RuntimeError("Tesseract recognition was disposed")
            try:
                async with asyncio.timeout(self._timeout):
                    process = await self._start()
                    assert process.stdin is not None and process.stdout is not None
                    if generation != self._generation:
                        raise RuntimeError("Tesseract recognition was disposed")
                    request = {
                        "image": b64encode(image["data"]).decode("ascii"),
                        "language": language,
                        "models": str(models.resolve()) if models is not None else None,
                    }
                    process.stdin.write(json.dumps(request).encode("utf-8") + b"\n")
                    await process.stdin.drain()
                    reply = json.loads(await process.stdout.readline())
            except (OSError, ValueError, TimeoutError):
                await self._stop()
                if generation != self._generation:
                    raise RuntimeError("Tesseract recognition was disposed") from None
                raise RuntimeError(
                    "Tesseract WASM could not recognize the image"
                ) from None
            except (asyncio.CancelledError, RuntimeError):
                await self._stop()
                raise
            if generation != self._generation:
                raise RuntimeError("Tesseract recognition was disposed")
            if isinstance(reply, dict) and reply.get("error"):
                if reply.get("restart"):
                    await self._stop()
                raise RuntimeError("Tesseract WASM could not recognize the image")
            if not isinstance(reply, dict) or not isinstance(reply.get("text"), str):
                raise TypeError("Tesseract WASM returned an invalid result")
            confidence = reply.get("confidence")
            return single_page(
                reply["text"],
                confidence / 100 if type(confidence) in {int, float} else None,
            )
