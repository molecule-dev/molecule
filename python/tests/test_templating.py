"""Templating registration, render isolation, and responsive email semantics."""

import asyncio
import json
import os
import shutil
import subprocess

import pytest
from bs4 import BeautifulSoup
from molecule_api.bond import BondRegistry
from molecule_api.templating import Templates

pytest.importorskip("pybars")

from molecule_api.bonds.handlebars_templating import HandlebarsTemplates

_HBS = "{{> head}}{{#each people}}{{@index}}:{{../headline}}-{{up name}};{{else}}empty{{/each}}{{#if zero includeZero=true}}zero{{/if}}"
_MJML = """<mjml><mj-head><mj-title>{{title}}</mj-title></mj-head><mj-body><mj-section><mj-column>
<mj-text>Hello {{name}}</mj-text><mj-button href="{{url}}">Visit site</mj-button>
</mj-column></mj-section></mj-body></mjml>"""


async def test_core_handlebars_compile_helpers_partials_and_async_render_isolation():
    registry = Templates(BondRegistry())
    independent = Templates(BondRegistry())
    assert not registry.has_provider()
    with pytest.raises(LookupError, match="Template provider not configured"):
        await registry.compile("unused")
    registered = HandlebarsTemplates()
    registry.set_provider(registered)
    registry.register_helper("up", lambda value: value.upper())
    registry.register_partial("head", "<h1>{{headline}}</h1>")
    assert registry.get_provider() is registered and not independent.has_provider()
    data = {
        "headline": "Hello <x>",
        "people": [{"name": "alice"}, {"name": "bob=cat"}],
        "zero": 0,
    }
    expected = "<h1>Hello &lt;x&gt;</h1>0:Hello &lt;x&gt;-ALICE;1:Hello &lt;x&gt;-BOB&#x3D;CAT;zero"
    assert await registry.render(_HBS, data) == expected
    compiled = await registry.compile(_HBS)
    assert compiled.id.startswith("hbs-") and compiled.source == _HBS
    assert await registry.render_compiled(compiled, data) == expected
    assert await HandlebarsTemplates().render_compiled(compiled, data) == expected
    override, retained = await asyncio.gather(
        registry.render(
            _HBS,
            data,
            {
                "escape": False,
                "helpers": {"up": lambda value: f"({value})"},
                "partials": {"head": "local-"},
            },
        ),
        registry.render(_HBS, data),
    )
    assert override == "local-0:Hello <x>-(alice);1:Hello <x>-(bob=cat);zero"
    assert retained == expected
    assert (
        await registry.render(
            '{{value}} {{{value}}} {{array.length}} {{lookup user "missing"}}',
            {"value": "<&=>", "array": [1, 2], "user": {"name": "fixture"}},
        )
        == "&lt;&amp;&#x3D;&gt; <&=> 2 "
    )


def _semantic_email(html):
    document = BeautifulSoup(html, "html.parser")
    return (
        document.title.get_text(strip=True),
        document.body.get_text(" ", strip=True),
        document.find("a")["href"],
    )


async def test_mjml_compilation_warning_levels_and_bounded_local_includes(tmp_path):
    pytest.importorskip("mjml")
    from mjml import MjmlError
    from molecule_api.bonds.mjml_templating import MjmlTemplates, MjmlValidationError

    data = {
        "title": "Receipt",
        "name": "Ada & Lee",
        "url": "https://example.test/order?d=1&t=2",
    }
    provider = MjmlTemplates()
    html = await provider.render(_MJML, data)
    assert _semantic_email(html) == (
        "Receipt",
        "Hello Ada & Lee Visit site",
        data["url"],
    )
    compiled = await provider.compile(_MJML)
    assert (
        compiled.id.startswith("mjml-")
        and await provider.render_compiled(compiled, data) == html
    )
    assert await MjmlTemplates(beautify=True).render(_MJML, data) != html
    strict = MjmlTemplates(validation_level="strict")
    warning_markup = _MJML.replace("<mjml>", '<mjml typo="bad">')
    with pytest.raises(MjmlValidationError, match="unexpected-attribute"):
        await strict.render(warning_markup, data)
    assert "Hello Ada" in await strict.render_compiled(
        await strict.compile(warning_markup), data
    )
    templates = tmp_path / "templates"
    templates.mkdir()
    (templates / "content.mjml").write_text(
        "<mj-section><mj-column><mj-text>Local include</mj-text></mj-column></mj-section>",
        encoding="utf-8",
    )
    local = MjmlTemplates(file_path=templates)
    included = '<mjml><mj-body><mj-include path="content.mjml" /></mj-body></mjml>'
    assert "Local include" in await local.render(included, {})
    with pytest.raises(MjmlError):
        await local.render(included.replace("content.mjml", "../outside.mjml"), {})


async def test_original_handlebars_output_and_mjml_content():
    directory = os.getenv("MOLECULE_TEST_TEMPLATE_JS_DIR")
    if not directory or not shutil.which("node"):
        pytest.skip("Published templating providers are opt-in")
    pytest.importorskip("mjml")
    from molecule_api.bonds.mjml_templating import MjmlTemplates

    script = """
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import fs from 'node:fs';
const dir = process.argv[1];
const fixture = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = {};
for (const [name, key] of [['handlebars','hbs'], ['mjml','markup']]) {
    const file = join(dir, 'node_modules', '@molecule', `api-templating-${name}`, 'dist', 'provider.js');
    const {createProvider} = await import(pathToFileURL(file));
    const provider = createProvider({helpers:{up:value=>value.toUpperCase()},partials:{head:'<h1>{{headline}}</h1>'}});
    out[key] = await provider.render(fixture[key], fixture.data);
    if (key === 'hbs') out.values = await provider.render(fixture.values, fixture.data);
}
process.stdout.write(JSON.stringify(out));
"""
    data = {
        "headline": "Hello <x>",
        "people": [{"name": "alice=smith"}],
        "zero": 0,
        "title": "Receipt",
        "name": "Ada & Lee",
        "url": "https://example.test/order?t=2&x=3",
        "values": [2.0, 1e-6, 1e21, None, {"label": "map"}],
        "unicode": "é😀",
    }
    values_template = "{{values}} / {{unicode.length}}"
    completed = await asyncio.to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script, directory],
        input=json.dumps(
            {"hbs": _HBS, "markup": _MJML, "values": values_template, "data": data}
        ),
        text=True,
        capture_output=True,
        check=True,
        timeout=20,
    )
    expected = json.loads(completed.stdout)
    handlebars = HandlebarsTemplates(
        helpers={"up": lambda value: value.upper()},
        partials={"head": "<h1>{{headline}}</h1>"},
    )
    assert await handlebars.render(_HBS, data) == expected["hbs"]
    assert await handlebars.render(values_template, data) == expected["values"]
    assert (
        await handlebars.render(
            "{{#if value}}present{{else}}empty{{/if}}", {"value": float("nan")}
        )
        == "empty"
    )
    assert _semantic_email(
        await MjmlTemplates().render(_MJML, data)
    ) == _semantic_email(expected["markup"])
