"""Render with the pinned Handlebars compiler inside Python's ECMAScript runtime."""

import json
from collections.abc import Mapping
from functools import lru_cache
from pathlib import Path
from typing import Any

from pybars import strlist
from quickjs import Context, JSException

from molecule_api.js_values import js_json_stringify
from molecule_api.templating import TemplateData, TemplateHelper

HANDLEBARS_VERSION = "4.7.10"


@lru_cache(maxsize=8)
def _distribution(packages: Path) -> str:
    directory = packages / "node_modules" / "handlebars"
    manifest = json.loads((directory / "package.json").read_text(encoding="utf-8"))
    if manifest.get("version") != HANDLEBARS_VERSION:
        raise RuntimeError(
            "The managed Handlebars version does not match the Python bond"
        )
    return (directory / "dist" / "handlebars.js").read_text(encoding="utf-8")


def _context(packages: Path, *, has_helpers: bool = False) -> Context:
    runtime = Context()
    runtime.set_memory_limit(64 * 1024 * 1024)
    runtime.set_max_stack_size(1024 * 1024)
    # QuickJS does not allow a Python callback when its interrupt timer is active.
    if not has_helpers:
        runtime.set_time_limit(1)
    runtime.eval(_distribution(packages))
    return runtime


def precompile_handlebars(packages: Path, source: str, escape: bool) -> str:
    runtime = _context(packages)
    compile = runtime.eval(
        "(source, escape) => Handlebars.precompile(source, {noEscape: !escape})"
    )
    try:
        return compile(source, escape)
    except JSException as error:
        raise ValueError("Handlebars could not compile the template") from error


def render_handlebars(
    packages: Path,
    source: str,
    data: TemplateData,
    escape: bool,
    helpers: Mapping[str, TemplateHelper],
    partials: Mapping[str, str],
    *,
    compiled: str | None = None,
) -> str:
    runtime = _context(packages, has_helpers=bool(helpers))
    callback_error = None

    def helper(name: str, encoded: str, branch: Any, inverse: Any) -> str:
        nonlocal callback_error
        arguments, keywords, context = json.loads(encoded)
        if branch is not None:
            arguments.insert(
                0,
                {
                    "fn": lambda value=context: branch(js_json_stringify(value)),
                    "inverse": lambda value=context: inverse(js_json_stringify(value)),
                },
            )
        try:
            value = helpers[name](*arguments, **keywords)
        except Exception as error:  # Preserve the registered Python helper's exception.
            callback_error = error
            raise
        return js_json_stringify(
            {
                "value": str(value) if isinstance(value, strlist) else value,
                "safe": isinstance(value, strlist),
            }
        )

    if helpers:
        runtime.add_callable("_pythonTemplateHelper", helper)
    render = runtime.eval(
        """(wire, spec) => {
            const options = JSON.parse(wire);
            const environment = Handlebars.create();
            for (const name of options.names) environment.registerHelper(name, function (...args) {
                const config = args.pop();
                const wrap = branch => typeof branch === 'function'
                    ? input => branch(JSON.parse(input))
                    : null;
                const reply = JSON.parse(_pythonTemplateHelper(name,
                    JSON.stringify([args, config.hash, this]), wrap(config.fn), wrap(config.inverse)));
                return reply.safe ? new Handlebars.SafeString(reply.value) : reply.value;
            });
            for (const [name, body] of Object.entries(options.partials)) {
                environment.registerPartial(name, body);
            }
            const template = spec
                ? environment.template(spec)
                : environment.compile(options.source, {noEscape: !options.escape});
            return template(options.data);
        }"""
    )
    try:
        specification = runtime.eval(f"({compiled})") if compiled is not None else None
        return render(
            js_json_stringify(
                {
                    "source": source,
                    "data": data,
                    "escape": escape,
                    "partials": partials,
                    "names": list(helpers),
                }
            ),
            specification,
        )
    except JSException as error:
        if callback_error is not None:
            raise callback_error from None
        raise ValueError("Handlebars could not render the template") from error
