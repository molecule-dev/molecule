"""Localized transactional templates and delivery through the bonded email transport."""

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date
from html import escape
from importlib.resources import files
from types import MappingProxyType
from typing import cast
from urllib.parse import urlsplit

from molecule_api.bond import BondRegistry
from molecule_api.emails import (
    EmailMessage,
    Emails,
    EmailSendResult,
    Recipient,
    Recipients,
)
from molecule_api.i18n import I18nProvider, interpolate

_OVERRIDE = "email-template"


@dataclass(frozen=True)
class EmailTemplate:
    key: str
    subject_key: str
    default_subject: str
    text_key: str
    default_text: str
    html_key: str | None = None
    default_html: str | None = None
    variables: tuple[str, ...] = ()


@dataclass(frozen=True, repr=False)
class RenderedEmail:
    subject: str
    text: str
    html: str | None = None


@dataclass(frozen=True)
class SendTemplateOptions:
    to: Recipients
    sender: Recipient
    cc: Recipients = ()
    bcc: Recipients = ()
    reply_to: Recipient | None = None
    variables: Mapping[str, object] = field(default_factory=dict, repr=False)
    locale: str | None = None


def _load_templates() -> tuple[Mapping[str, str], Mapping[str, EmailTemplate]]:
    source = files("molecule_api").joinpath("default_email_templates.json")
    bundle = json.loads(source.read_text(encoding="utf-8"))
    templates = {
        key: EmailTemplate(
            key=key,
            subject_key=item["subjectKey"],
            default_subject=item["defaultSubject"],
            text_key=item["textKey"],
            default_text=item["defaultText"],
            html_key=item.get("htmlKey"),
            default_html=item.get("defaultHtml"),
            variables=tuple(item.get("variables", ())),
        )
        for key, item in bundle["templates"].items()
    }
    return MappingProxyType(bundle["keys"]), MappingProxyType(templates)


TEMPLATE_KEYS, DEFAULT_TEMPLATES = _load_templates()


def _normalize(value: object) -> object:
    if value is None:
        return ""
    if isinstance(value, (str, int, float, bool, date)):
        return value
    try:
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    except (ValueError, TypeError):
        return str(value)


def _escape_value(variable: str, value: object) -> str:
    if isinstance(value, bool):
        text = str(value).lower()
    elif isinstance(value, date):
        text = value.strftime("%x")
    else:
        text = str(value)
    if variable.lower().endswith("url"):
        try:
            scheme = urlsplit(text).scheme.lower()
        except ValueError:
            return ""
        if scheme not in {"", "http", "https", "mailto"}:
            return ""
    return escape(text, quote=True)


class EmailTemplates:
    """Keep local overrides and transport selection scoped to one application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def register_template(self, template: EmailTemplate) -> None:
        self.bonds.bond(_OVERRIDE, template.key, template)

    def register_templates(self, templates: Iterable[EmailTemplate]) -> None:
        for template in templates:
            self.register_template(template)

    def get_template(self, key: str) -> EmailTemplate | None:
        if self.bonds.is_bonded(_OVERRIDE, key):
            return self.bonds.require(_OVERRIDE, key, as_type=EmailTemplate)
        return DEFAULT_TEMPLATES.get(key)

    def clear_registry(self) -> None:
        self.bonds.unbond_all(_OVERRIDE)

    def list_templates(self) -> list[EmailTemplate]:
        registered = cast(Mapping[str, EmailTemplate], self.bonds.get_all(_OVERRIDE))
        return [
            *registered.values(),
            *(
                template
                for key, template in DEFAULT_TEMPLATES.items()
                if key not in registered
            ),
        ]

    def _translate(
        self,
        key: str,
        values: Mapping[str, object],
        default: str,
        locale: str | None,
    ) -> str:
        provider = self.bonds.get("i18n")
        if isinstance(provider, I18nProvider):
            return provider.translate(key, values, default=default, locale=locale)
        return interpolate(default, values)

    def render_template(
        self,
        template: EmailTemplate,
        variables: Mapping[str, object] | None = None,
        locale: str | None = None,
    ) -> RenderedEmail:
        values = {name: "" for name in template.variables}
        values.update(
            {name: _normalize(value) for name, value in (variables or {}).items()}
        )
        subject = self._translate(
            template.subject_key, values, template.default_subject, locale
        )
        text = self._translate(template.text_key, values, template.default_text, locale)
        html = None
        if template.html_key:
            escaped = {
                name: _escape_value(name, value) for name, value in values.items()
            }
            fallback = (
                template.default_html
                if template.default_html is not None
                else template.default_text
            )
            html = self._translate(template.html_key, escaped, fallback, locale)
        return RenderedEmail(subject=subject, text=text, html=html)

    async def send_template(
        self, key: str, options: SendTemplateOptions
    ) -> EmailSendResult:
        template = self.get_template(key)
        if template is None:
            message = self._translate(
                "emailTemplates.error.unknownTemplate",
                {"key": key},
                'sendTemplate: no template registered with key "{{key}}".',
                options.locale,
            )
            raise LookupError(message)
        rendered = self.render_template(template, options.variables, options.locale)
        return await Emails(self.bonds).send_mail(
            EmailMessage(
                sender=options.sender,
                to=options.to,
                cc=options.cc,
                bcc=options.bcc,
                reply_to=options.reply_to,
                subject=rendered.subject,
                text=rendered.text,
                html=rendered.html,
                subject_key=template.subject_key,
                text_key=template.text_key,
                html_key=template.html_key,
            )
        )
