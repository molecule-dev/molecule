"""Localized transactional templates and delivery through the bonded email transport."""

import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime
from html import escape
from importlib.resources import files
from types import MappingProxyType
from typing import cast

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
_MARKER = re.compile(r"xMoleculeValue([0-9]{1,12})Endx")
_LEFTOVER = re.compile(r"\{\{\s*\w+\s*\}\}", re.ASCII)
_TAG = re.compile(
    r"<\s*(/?)\s*([a-z][a-z0-9:-]*)(?:\"[^\"]*\"|'[^']*'|[^>\"'])*>", re.IGNORECASE
)
_OPEN_QUOTED = re.compile(r"([^\s\"'>/=]+)\s*=\s*([\"'])(?:(?!\2)[\s\S])*\Z")
_OPEN_BARE = re.compile(r"([^\s\"'>/=]+)\s*=\s*([^\s>]*)\Z")
_SCHEME = re.compile(r"^([a-z][a-z0-9+.-]*):", re.IGNORECASE)
_BARE_DELIMITERS = re.compile(r"[\s`=]")
_LINK_SCHEMES = {"http", "https", "mailto", "tel"}
_CODE_ELEMENTS = {
    "script",
    "style",
    "xmp",
    "iframe",
    "noembed",
    "noframes",
    "plaintext",
}
_ADDRESS_ATTRIBUTES = {
    "href",
    "src",
    "action",
    "formaction",
    "poster",
    "background",
    "cite",
    "longdesc",
    "usemap",
    "data",
    "srcset",
    "ping",
    "xlink:href",
}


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


def _shown(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return interpolate("{{value}}", {"value": value})
    if isinstance(value, date):
        if isinstance(value, datetime) and value.tzinfo is not None:
            value = value.astimezone().date()
        return f"{value.month}/{value.day}/{value.year}"
    try:
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    except (ValueError, TypeError, RecursionError):
        return str(value)


def _tag_is_open(body: str, start: int) -> bool:
    quote = ""
    for character in body[start + 1 :]:
        if quote:
            if character == quote:
                quote = ""
        elif character in {"'", '"'}:
            quote = character
        elif character == ">":
            return False
    return True


def _in_code_element(body: str) -> bool:
    element = None
    for match in _TAG.finditer(body):
        closing, name = match[1], match[2].lower()
        if element is None and not closing and name in _CODE_ELEMENTS:
            element = name
        elif closing and element == name and name != "plaintext":
            element = None
    return element is not None


def _written_html(value: str, before: str) -> str:
    start = before.rfind("<")
    if _in_code_element(before):
        return ""
    if start < 0 or not _tag_is_open(before, start):
        return escape(value, quote=True).replace("&#x27;", "&#39;")

    tag = before[start:]
    quoted = _OPEN_QUOTED.search(tag)
    attribute = quoted or _OPEN_BARE.search(tag)
    if attribute is None:
        return ""
    name = attribute[1].lower()
    if name.startswith("on") or name in {"srcdoc", "style"}:
        return ""
    at_start = tag.endswith(attribute[2]) if quoted else not attribute[2]
    if at_start and name in _ADDRESS_ATTRIBUTES:
        compact = "".join(character for character in value if character > " ")
        if (scheme := _SCHEME.match(compact)) and scheme[
            1
        ].lower() not in _LINK_SCHEMES:
            value = "#"
    escaped = escape(value, quote=True).replace("&#x27;", "&#39;")
    return (
        escaped
        if quoted
        else _BARE_DELIMITERS.sub(lambda m: f"&#{ord(m[0])};", escaped)
    )


def _fill(template: str, values: list[str], *, markup: bool = False) -> str:
    template = _LEFTOVER.sub("", template)

    def replace(match: re.Match[str]) -> str:
        slot = int(match[1])
        value = values[slot] if slot < len(values) else ""
        return _written_html(value, template[: match.start()]) if markup else value

    return _MARKER.sub(replace, template)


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
        variables = variables or {}
        markers = {
            name: f"xMoleculeValue{index}Endx" for index, name in enumerate(variables)
        }
        values = [_shown(value) for value in variables.values()]
        subject = _fill(
            self._translate(
                template.subject_key, markers, template.default_subject, locale
            ),
            values,
        )
        text = _fill(
            self._translate(template.text_key, markers, template.default_text, locale),
            values,
        )
        html = None
        if template.html_key:
            fallback = (
                template.default_html
                if template.default_html is not None
                else template.default_text
            )
            html = _fill(
                self._translate(template.html_key, markers, fallback, locale),
                values,
                markup=True,
            )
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
