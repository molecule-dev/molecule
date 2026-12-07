"""Responsive email rendering with Handlebars and native MRML."""

from asyncio import to_thread
from collections.abc import Mapping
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
    ) -> None:
        super().__init__(helpers=helpers, partials=partials)
        if validation_level not in ("strict", "soft", "skip"):
            raise ValueError("Unexpected MJML validation level.")
        self._strict = validation_level == "strict"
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

    async def render(
        self, template: str, data: TemplateData, options: RenderOptions | None = None
    ) -> str:
        text = await super().render(template, data, options)
        return await to_thread(self._html, text, self._strict)

    async def compile(self, template: str) -> CompiledTemplate:
        compiled = await super().compile(template)
        return CompiledTemplate(f"mjml-{next(_MJML_IDS)}", template, compiled.compiled)

    async def render_compiled(
        self, compiled: CompiledTemplate, data: TemplateData
    ) -> str:
        text = await super().render_compiled(compiled, data)
        return await to_thread(self._html, text, False)
