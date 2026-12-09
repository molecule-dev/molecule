"""Responsive email rendering with Handlebars and MJML."""

import asyncio
import json
import os
import shutil
from collections.abc import Mapping
from contextlib import suppress
from importlib.resources import as_file, files
from itertools import count
from pathlib import Path
from typing import Literal

from bs4 import BeautifulSoup
from mjml import parse

from molecule_api.bonds.handlebars_templating import HandlebarsTemplates
from molecule_api.templating import (
    CompiledTemplate,
    RenderOptions,
    TemplateData,
    TemplateHelper,
)

MjmlValidationLevel = Literal["strict", "soft", "skip"]
_MJML_IDS = count(1)
MJML_VERSION = "5.4.1"


class MjmlValidationError(ValueError):
    pass


class MjmlTemplates(HandlebarsTemplates):
    def __init__(
        self,
        *,
        validation_level: MjmlValidationLevel = "soft",
        minify: bool = False,
        beautify: bool = False,
        file_path: str | Path | None = None,
        helpers: Mapping[str, TemplateHelper] | None = None,
        partials: Mapping[str, str] | None = None,
        node_packages: str | Path | None = None,
    ) -> None:
        packages = node_packages or os.getenv("MJML_NODE_PACKAGES")
        super().__init__(helpers=helpers, partials=partials, node_packages=packages)
        self._mjml_packages = (
            Path(packages).expanduser().resolve() if packages else None
        )
        if validation_level not in ("strict", "soft", "skip"):
            raise ValueError("Unexpected MJML validation level.")
        self._validation = validation_level
        self._minify = minify
        self._beautify = beautify and not minify
        if file_path is None:
            self._root = None
        else:
            base = Path(file_path).expanduser().resolve()
            self._root = base if base.is_dir() else base.parent

    def _include(self, path: str) -> str:
        if self._root is None:
            raise ValueError("MJML includes require a configured template directory.")
        source = (self._root / path).resolve()
        if not source.is_relative_to(self._root) or not source.is_file():
            raise ValueError("MJML include is unavailable in the template directory.")
        return source.read_text(encoding="utf-8")

    def _html(self, source: str, strict: bool) -> str:
        template = parse(
            source, include_loader=self._include if self._root is not None else None
        )
        if strict and template.warnings:
            warnings = ", ".join(
                sorted({warning.kind for warning in template.warnings})
            )
            raise MjmlValidationError(f"MJML validation errors ({warnings}).")
        html = template.render()
        if self._beautify:
            return BeautifulSoup(html, "html.parser").prettify()
        return html

    async def _render_html(self, source: str, *, compiled: bool = False) -> str:
        validation = (
            "soft" if compiled and self._validation == "strict" else self._validation
        )
        if self._mjml_packages is None:
            return await asyncio.to_thread(self._html, source, validation == "strict")
        node = shutil.which("node")
        if node is None:
            raise RuntimeError("Managed MJML rendering requires Node.js")
        wire = json.dumps(
            {
                "source": source,
                "root": str(self._root) if self._root else None,
                "validationLevel": validation,
                "minify": self._minify,
                "beautify": self._beautify,
            }
        ).encode()
        worker = files("molecule_api.bonds").joinpath("mjml_worker.mjs")
        with as_file(worker) as program:
            process = await asyncio.create_subprocess_exec(
                node,
                str(program),
                str(self._mjml_packages),
                MJML_VERSION,
                env={"PATH": os.getenv("PATH", os.defpath)},
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                stdout, _ = await asyncio.wait_for(process.communicate(wire), 30)
            finally:
                if process.returncode is None:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await process.wait()
        try:
            response = json.loads(stdout)
        except ValueError:
            raise RuntimeError("The managed MJML runtime could not start") from None
        if response.get("error") == "validation":
            raise MjmlValidationError("MJML validation failed.")
        if response.get("error") == "include":
            raise MjmlValidationError(
                "MJML include is unavailable in the template directory."
            )
        if not isinstance(html := response.get("html"), str):
            raise MjmlValidationError("MJML could not render the template.")
        return html

    async def render(
        self, template: str, data: TemplateData, options: RenderOptions | None = None
    ) -> str:
        text = await super().render(template, data, options)
        return await self._render_html(text)

    async def compile(self, template: str) -> CompiledTemplate:
        compiled = await super().compile(template)
        return CompiledTemplate(f"mjml-{next(_MJML_IDS)}", template, compiled.compiled)

    async def render_compiled(
        self, compiled: CompiledTemplate, data: TemplateData
    ) -> str:
        text = await super().render_compiled(compiled, data)
        return await self._render_html(text, compiled=True)
