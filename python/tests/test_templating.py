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


async def test_managed_handlebars_matches_native_blocks_and_compiled_helpers(
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_TEMPLATE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Handlebars engine is unavailable")
    template = (
        '{{#*inline "badge"}}<strong>{{name}}</strong>{{/inline}}'
        "{{#choice enabled}}"
        "{{#each people as |person ordinal|}}{{ordinal}}={{> badge person}}/"
        '{{up person.name prefix="Visitor "}};{{else}}empty{{/each}}'
        "{{else}}disabled{{/choice}}"
        '{{> (lookup . "footer")}}'
    )
    data = {
        "enabled": True,
        "people": [{"name": "Ada <x>"}, {"name": "Jo <= 12"}],
        "footer": "end",
    }
    native = await run_original_provider(
        "bonds/templating/handlebars",
        """
        const engine = provider.createProvider({
          helpers: {
            up: (name, options) => options.hash.prefix + name.toUpperCase(),
            choice(enabled, options) { return enabled ? options.fn(this) : options.inverse(this); },
          },
          partials: {end: 'global[{{people.length}}]'},
        });
        const compiled = await engine.compile(data.source);
        const defaults = await engine.renderCompiled(compiled, data.context);
        const overrides = await engine.render(data.source, data.context, {
          escape: false, partials: {end: 'local[{{people.length}}]'},
        });
        const disabled = await engine.renderCompiled(compiled, {...data.context, enabled: false});
        engine.registerHelper('up', name => name);
        engine.registerPartial('end', 'updated');
        const updated = await engine.renderCompiled(compiled, data.context);
        console.log(JSON.stringify({defaults, overrides, disabled, updated}));
        """,
        {"source": template, "context": data},
        fixtures=[fixture],
    )
    managed = HandlebarsTemplates(
        node_packages=fixture,
        helpers={
            "up": lambda name, *, prefix: prefix + name.upper(),
            "choice": lambda block, enabled: (
                block["fn"]() if enabled else block["inverse"]()
            ),
        },
        partials={"end": "global[{{people.length}}]"},
    )
    compiled = await managed.compile(template)
    assert await managed.render_compiled(compiled, data) == native["defaults"]
    assert (
        await managed.render(
            template,
            data,
            {"escape": False, "partials": {"end": "local[{{people.length}}]"}},
        )
        == native["overrides"]
    )
    assert (
        await managed.render_compiled(compiled, {**data, "enabled": False})
        == native["disabled"]
    )
    managed.register_helper("up", lambda name, **_: name)
    managed.register_partial("end", "updated")
    assert await managed.render_compiled(compiled, data) == native["updated"]


async def test_managed_mjml_matches_full_html_from_native(
    tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_TEMPLATE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Handlebars and MJML engines are unavailable")
    pytest.importorskip("mjml")
    from molecule_api.bonds.mjml_templating import MjmlTemplates, MjmlValidationError

    data = {
        "title": "Receipt",
        "name": "Ada & Lee",
        "url": "https://example.test/order?t=2&x=3",
    }
    invalid = _MJML.replace("<mj-text>", '<mj-text typo="bad">')
    fixtures = tmp_path / "templates"
    fixtures.mkdir()
    (fixtures / "content.mjml").write_text(
        "<mj-section><mj-column><mj-text>Local include</mj-text></mj-column></mj-section>",
        encoding="utf-8",
    )
    included = '<mjml><mj-body><mj-include path="content.mjml" /></mj-body></mjml>'
    original = await run_original_provider(
        "bonds/templating/mjml",
        """
        const valid = data.source;
        const output = {};
        for (const [name, config] of Object.entries({
          default: {}, minify: {minify: true}, beautify: {beautify: true},
          skip: {validationLevel: 'skip'},
        })) {
          const engine = provider.createProvider(config);
          output[name] = await engine.render(valid, data.context);
        }
        const strict = provider.createProvider({validationLevel: 'strict'});
        try { await strict.render(data.invalid, data.context); output.rejected = false; }
        catch { output.rejected = true; }
        output.compiled = await strict.renderCompiled(await strict.compile(data.invalid), data.context);
        const local = provider.createProvider({filePath: data.root});
        output.include = await local.render(data.include, {});
        console.log(JSON.stringify(output));
        """,
        {
            "source": _MJML,
            "context": data,
            "invalid": invalid,
            "root": str(fixtures),
            "include": included,
        },
        fixtures=[fixture],
    )
    for name, config in {
        "default": {},
        "minify": {"minify": True},
        "beautify": {"beautify": True},
        "skip": {"validation_level": "skip"},
    }.items():
        assert (
            await MjmlTemplates(node_packages=fixture, **config).render(_MJML, data)
            == original[name]
        )
    assert original["rejected"]
    strict = MjmlTemplates(node_packages=fixture, validation_level="strict")
    with pytest.raises(MjmlValidationError, match="validation"):
        await strict.render(invalid, data)
    assert (
        await strict.render_compiled(await strict.compile(invalid), data)
        == original["compiled"]
    )
    local = MjmlTemplates(node_packages=fixture, file_path=fixtures)
    assert await local.render(included, {}) == original["include"]
    assert "Local include" in original["include"]
    (tmp_path / "outside.mjml").write_text(
        "<mj-raw>Unrelated template</mj-raw>", encoding="utf-8"
    )
    try:
        outside = await local.render(
            included.replace("content.mjml", "../outside.mjml"), {}
        )
    except MjmlValidationError:
        pass
    else:
        assert "Unrelated template" not in outside
