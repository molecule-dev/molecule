"""Provider-neutral template rendering and application-scoped registration."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type TemplateData = Mapping[str, object]
type TemplateHelper = Callable[..., str]
_BOND = "templating"


@dataclass(frozen=True)
class CompiledTemplate:
    id: str
    source: str
    compiled: object = field(repr=False)


class RenderOptions(TypedDict, total=False):
    escape: bool
    helpers: Mapping[str, TemplateHelper]
    partials: Mapping[str, str]


class TemplateConfig(TypedDict, total=False):
    escape: bool
    templateDir: str
    fileExtension: str


@runtime_checkable
class TemplateProvider(Protocol):
    async def render(
        self, template: str, data: TemplateData, options: RenderOptions | None = None
    ) -> str: ...
    async def compile(self, template: str) -> CompiledTemplate: ...
    async def render_compiled(
        self, compiled: CompiledTemplate, data: TemplateData
    ) -> str: ...
    def register_helper(self, name: str, helper: TemplateHelper) -> None: ...
    def register_partial(self, name: str, template: str) -> None: ...


class Templates:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: TemplateProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> TemplateProvider:
        try:
            provider: object = self._bonds.require(_BOND)
        except LookupError as error:
            raise LookupError(
                "Template provider not configured. Register one first."
            ) from error
        if not isinstance(provider, TemplateProvider):
            raise TypeError("The templating bond must implement TemplateProvider.")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def render(
        self, template: str, data: TemplateData, options: RenderOptions | None = None
    ) -> str:
        return await self.get_provider().render(template, data, options)

    async def compile(self, template: str) -> CompiledTemplate:
        return await self.get_provider().compile(template)

    async def render_compiled(
        self, compiled: CompiledTemplate, data: TemplateData
    ) -> str:
        return await self.get_provider().render_compiled(compiled, data)

    def register_helper(self, name: str, helper: TemplateHelper) -> None:
        self.get_provider().register_helper(name, helper)

    def register_partial(self, name: str, template: str) -> None:
        self.get_provider().register_partial(name, template)
