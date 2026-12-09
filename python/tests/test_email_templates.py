"""Verify built-in templates, language overrides, HTML escaping, and delivery."""

import json
import os
import shutil
import subprocess
from dataclasses import asdict
from datetime import date
from pathlib import Path

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.simple_i18n import SimpleI18n
from molecule_api.email_templates import (
    TEMPLATE_KEYS,
    EmailTemplate,
    EmailTemplates,
    SendTemplateOptions,
)
from molecule_api.emails import Emails


def test_all_builtin_email_templates_fill_declared_variables_and_escape_html():
    templates = EmailTemplates(BondRegistry())
    assert {item.key for item in templates.list_templates()} == set(
        TEMPLATE_KEYS.values()
    )
    for template in templates.list_templates():
        rendered = templates.render_template(
            template,
            {
                "userName": '<example name="{{amount}}">',
                "appName": "Molecule & Co",
                "manageUrl": "https://example.test/plan?q=x&origin=email",
                "amount": {"major": 19, "currency": "USD"},
            },
        )
        assert "<example" in rendered.text
        assert "<example" not in rendered.html
        assert "&lt;example name=&quot;{{amount}}&quot;&gt;" in rendered.html
        assert "https://example.test/plan?q=x&amp;origin=email" in rendered.html
        assert "{{planName}}" not in rendered.html

    started = templates.get_template(TEMPLATE_KEYS["subscriptionStarted"])
    html = templates.render_template(started, {"manageUrl": "javascript:alert(1)"}).html
    assert "javascript:" not in html


def test_email_render_contexts_match_the_published_typescript_provider():
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_EMAIL_TEMPLATES_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned email templates adapter is unavailable")
    template = EmailTemplate(
        "render-contexts",
        "mail.fixture.subject",
        "Order {{quantity}} for {{name}}",
        "mail.fixture.body",
        "{{name}} on {{when}} {{details}} {{undefinedVariable}}",
        "mail.fixture.html",
        '<p>{{name}} {{locationUrl}}</p><a href="{{phone}}" aria-label="Order: {{name}}">Call</a>'
        "<a href={{unsupported}}>Details</a><div title={{name}}>Order</div>"
        "<style>{{styleLabel}}</style><p>{{literal}}</p>",
    )
    variables = {
        "quantity": 2.0,
        "name": "Lou's order = ready",
        "details": {"paid": True, "currency": "USD"},
        "locationUrl": "ftp://example.test/options",
        "phone": "tel:+12025550123",
        "unsupported": "ftp://example.test/details",
        "styleLabel": "customer label",
        "literal": "xMoleculeValue0Endx {{quantity}}",
    }
    wire_template = {
        "key": template.key,
        "subjectKey": template.subject_key,
        "defaultSubject": template.default_subject,
        "textKey": template.text_key,
        "defaultText": template.default_text,
        "htmlKey": template.html_key,
        "defaultHtml": template.default_html,
    }
    package = Path(oracle) / "node_modules/@molecule/api-email-templates"
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { template, variables } = JSON.parse(readFileSync(0, 'utf8'));
const { renderTemplate, listTemplates } = await import(`${process.argv[1]}/dist/index.js`);
const cases = [template, ...listTemplates()];
const results = cases.map(item => renderTemplate(item, { ...variables, when: new Date('2026-12-03T12:00Z') }));
console.log(JSON.stringify(results));
""",
            package.as_uri(),
        ],
        input=json.dumps({"template": wire_template, "variables": variables}),
        env={**os.environ, "TZ": "UTC", "LANG": "en_US.UTF-8"},
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    engine = EmailTemplates(BondRegistry())
    assert [
        asdict(engine.render_template(item, {**variables, "when": date(2026, 12, 3)}))
        for item in [template, *engine.list_templates()]
    ] == json.loads(result.stdout)


def test_email_omits_variables_in_executable_attributes():
    template = EmailTemplate(
        "context",
        "mail.context.subject",
        "Subject",
        "mail.context.text",
        "Text",
        "mail.context.html",
        '<p style="{{label}}">{{label}}</p><iframe srcdoc="{{label}}"></iframe>',
    )
    assert (
        EmailTemplates(BondRegistry())
        .render_template(template, {"label": "customer label"})
        .html
        == '<p style="">customer label</p><iframe srcdoc=""></iframe>'
    )


async def test_email_templates_send_locale_overrides_and_transport_metadata():
    bonds = BondRegistry()
    capture = EmailCapture()
    Emails(bonds).set_transport(capture)
    translations = SimpleI18n()
    translations.add_translations(
        "es",
        {
            "mail.hello.subject": "Bienvenido, {{name}}",
            "mail.hello.body": "Tu cuenta está activa.",
        },
    )
    bonds.bond("i18n", translations)
    templates = EmailTemplates(bonds)
    template = EmailTemplate(
        "hello",
        "mail.hello.subject",
        "Hello, {{name}}",
        "mail.hello.body",
        "Your account is active.",
        variables=("name",),
    )
    templates.register_templates([template])
    assert templates.list_templates()[0] == template
    configured = EmailTemplates(bonds)
    assert configured.get_template("hello") == template
    assert EmailTemplates(BondRegistry()).get_template("hello") is None
    assert configured.render_template(template, {"name": "Lou"}).subject == "Hello, Lou"

    options = SendTemplateOptions(
        sender="team@example.test",
        to="lou@example.test",
        cc=["copy@example.test"],
        bcc="blind@example.test",
        reply_to="reply@example.test",
        variables={"name": "Lou"},
        locale="es",
    )
    sent = await configured.send_template("hello", options)
    assert "lou@example.test" in sent.accepted
    message = capture.messages[0]
    assert message.subject == "Bienvenido, Lou"
    assert message.text == "Tu cuenta está activa."
    assert message.cc == options.cc and message.bcc == options.bcc
    assert message.reply_to == options.reply_to
    assert (
        message.subject_key == template.subject_key
        and message.text_key == template.text_key
    )
    assert message.html is None
    with pytest.raises(LookupError, match="unknown"):
        await configured.send_template("unknown", options)
    templates.clear_registry()
    assert templates.get_template("hello") is None
    assert len(templates.list_templates()) == 6
