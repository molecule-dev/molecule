"""Handlebars rendering with isolated helpers, partials, and compiled templates."""

import os
import sys
from asyncio import to_thread
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from itertools import count
from math import isnan
from pathlib import Path
from threading import Lock
from typing import Any

from pybars import Compiler, Scope, strlist

from molecule_api.bonds.handlebars_runtime import (
    precompile_handlebars,
    render_handlebars,
)
from molecule_api.js_values import js_string
from molecule_api.templating import (
    CompiledTemplate,
    RenderOptions,
    TemplateData,
    TemplateHelper,
)

_ESCAPE = str.maketrans(
    {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#x27;",
        "`": "&#x60;",
        "=": "&#x3D;",
    }
)
_COMPILER_LOCK = Lock()
_COMPILER = Compiler()
_HBS_IDS = count(1)
_METAVARS = frozenset({"@root", "@_parent", "@index", "@key", "@first", "@last"})
_FORBIDDEN = frozenset(
    {"constructor", "prototype", "__proto__", "__defineGetter__", "__defineSetter__"}
)


def _lookup(value: object, name: str) -> object:
    if name.startswith("__") or name in _FORBIDDEN:
        return None
    while isinstance(value, Scope):
        if name in _METAVARS:
            return value.get(name)
        if name == "this":
            while isinstance(value, Scope):
                value = value.context
            return value
        if value.overrides and name in value.overrides:
            return value.overrides[name]
        value = value.context
    if isinstance(value, Mapping):
        return value.get(name)
    if isinstance(value, (list, tuple, str)):
        if name == "length":
            if isinstance(value, str):
                return len(value.encode("utf-16-le", errors="surrogatepass")) // 2
            return len(value)
        if (
            len(name) < 18
            and name.isascii()
            and name.isdecimal()
            and (index := int(name)) < len(value)
        ):
            return value[index]
    return None


def _resolve(context: object, *segments: str) -> object:
    if segments == ("",) and isinstance(context, Scope):
        return _lookup(context, "this")
    carry = False
    for part in segments:
        if not part:
            continue
        key = "@" + part if carry else part
        carry = key.startswith("@@")
        if carry:
            key = key[1:]
        context = _lookup(context, key)
        if context is None:
            return None
    return context


def _text(value: object) -> str:
    if isinstance(value, (str, bool, int, float, Mapping, list, tuple)):
        return js_string(value)
    return ""


def _truthy(value: object, *, include_zero: bool) -> bool:
    if value is None or value is False or (isinstance(value, float) and isnan(value)):
        return False
    if isinstance(value, (list, tuple, str)):
        return bool(value)
    return value != 0 or include_zero


def _handlebars_if(scope, options, value, includeZero=False):
    branch = "fn" if _truthy(value, include_zero=includeZero) else "inverse"
    return options[branch](scope)


def _handlebars_unless(scope, options, value, includeZero=False):
    branch = "inverse" if _truthy(value, include_zero=includeZero) else "fn"
    return options[branch](scope)


def _safe_data(data: object) -> object:
    if isinstance(data, Mapping):
        return {
            key: _safe_data(value)
            for key, value in data.items()
            if isinstance(key, str)
        }
    if isinstance(data, (tuple, list)):
        return [_safe_data(value) for value in data]
    if data is None or type(data) in (str, int, float, bool):
        return data
    return None


def _compile(source: str, escape: bool) -> Callable[..., str]:
    def prepare(value: object, should_escape: bool) -> object:
        if isinstance(value, strlist):
            return value
        text = _text(value)
        return text.translate(_ESCAPE) if escape and should_escape else text

    # PyBars uses one shared compiler builder and retains a module for every compilation.
    # The render function owns its namespace even after removing that module from the cache.
    with _COMPILER_LOCK:
        compiled = _COMPILER.compile(source)
        sys.modules.pop(compiled.__module__, None)
    compiled.__globals__.update(prepare=prepare, resolve=_resolve)
    return compiled


def _adapt(helper: TemplateHelper) -> Callable[..., str]:
    def call(_scope: object, *args: object, **kwargs: object) -> str:
        return helper(*args, **kwargs)

    return call


@dataclass(frozen=True)
class _CompiledHandlebars:
    owner: "HandlebarsTemplates"
    renderer: Callable[..., str] | str
    escape: bool


class HandlebarsTemplates:
    def __init__(
        self,
        *,
        escape: bool = True,
        helpers: Mapping[str, TemplateHelper] | None = None,
        partials: Mapping[str, str] | None = None,
        node_packages: str | Path | None = None,
    ) -> None:
        self._escaping = escape
        self._helpers = dict(helpers or {})
        self._partials = dict(partials or {})
        self._lock = Lock()
        packages = node_packages or os.getenv("HANDLEBARS_NODE_PACKAGES")
        self._node_packages = (
            Path(packages).expanduser().resolve() if packages else None
        )

    def register_helper(self, name: str, helper: TemplateHelper) -> None:
        with self._lock:
            self._helpers[name] = helper

    def register_partial(self, name: str, template: str) -> None:
        with self._lock:
            self._partials[name] = template

    def _render(
        self,
        renderer: Callable[..., str] | str | None,
        data: TemplateData,
        escape: bool,
        options: RenderOptions | None = None,
        *,
        source: str = "",
    ) -> str:
        options = options or {}
        with self._lock:
            user_helpers = {**self._helpers, **options.get("helpers", {})}
            user_partials = {**self._partials, **options.get("partials", {})}
        if self._node_packages is not None:
            return render_handlebars(
                self._node_packages,
                source,
                _safe_data(data),
                escape,
                user_helpers,
                user_partials,
                compiled=renderer if isinstance(renderer, str) else None,
            )
        if not callable(renderer):
            renderer = _compile(source, escape)
        default_helpers: dict[str, Any] = {
            "lookup": lambda _scope, value, name: _lookup(value, str(name)),
            "if": _handlebars_if,
            "unless": _handlebars_unless,
        }
        helpers = {
            **default_helpers,
            **{name: _adapt(fn) for name, fn in user_helpers.items()},
        }
        return renderer(
            _safe_data(data),
            helpers=helpers,
            partials={
                name: _compile(part, escape) for name, part in user_partials.items()
            },
        )

    async def render(
        self, template: str, data: TemplateData, options: RenderOptions | None = None
    ) -> str:
        escape = (options or {}).get("escape", self._escaping)
        return await to_thread(
            self._render, None, data, escape, options, source=template
        )

    async def compile(self, template: str) -> CompiledTemplate:
        delegate = (
            await to_thread(
                precompile_handlebars, self._node_packages, template, self._escaping
            )
            if self._node_packages is not None
            else await to_thread(_compile, template, self._escaping)
        )
        return CompiledTemplate(
            f"hbs-{next(_HBS_IDS)}",
            template,
            _CompiledHandlebars(self, delegate, self._escaping),
        )

    async def render_compiled(
        self, compiled: CompiledTemplate, data: TemplateData
    ) -> str:
        if not isinstance(delegate := compiled.compiled, _CompiledHandlebars):
            raise TypeError("Expected a compiled Handlebars template.")
        return await to_thread(
            delegate.owner._render, delegate.renderer, data, delegate.escape
        )
