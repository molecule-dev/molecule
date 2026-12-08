"""Molecule cookie parsing and Express-compatible signed cookie verification."""

import base64
import hmac
import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Protocol, TypedDict, cast, runtime_checkable
from urllib.parse import unquote

from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send

from molecule_api.bond import BondRegistry
from molecule_api.security import web_utf8

_PARSER = "cookie-parser"
_FACTORY = "cookie-parser:factory"
type CookieSecrets = str | Sequence[str] | None
type Cookies = tuple[dict[str, object], dict[str, object]]


class CookieParseOptions(TypedDict, total=False):
    decode: Callable[[str], str]


@runtime_checkable
class CookieParserProvider(Protocol):
    def parse(self, header: str) -> Cookies: ...


@dataclass(frozen=True)
class CookieSigningKey:
    material: bytes = field(repr=False)


@runtime_checkable
class CookieSigningProvider(Protocol):
    def get_signing_key(self) -> CookieSigningKey | None: ...


type CookieParserFactory = Callable[
    [CookieSecrets, CookieParseOptions], CookieParserProvider
]


def _decode(value: str) -> str:
    if re.search(r"%(?![0-9a-fA-F]{2})", value):
        raise ValueError("Malformed cookie encoding")
    return unquote(value, errors="strict")


def _invalid_constant(_: str) -> None:
    raise ValueError("Invalid cookie JSON")


def _json_cookie(value: str | bool) -> object:
    if not isinstance(value, str) or not value.startswith("j:"):
        return value
    try:
        parsed = json.loads(value[2:], parse_constant=_invalid_constant)
    except ValueError:
        return value
    if (
        parsed is None
        or parsed is False
        or (isinstance(parsed, (str, int, float)) and not parsed)
    ):
        return value
    return parsed


def cookie_mac(secret: bytes, value: str) -> bytes:
    return base64.b64encode(hmac.digest(secret, web_utf8(value), "sha256")).rstrip(b"=")


class CookieParser:
    """Parse ordinary cookies and verify signed cookies with rotatable keys."""

    def __init__(
        self,
        secret: CookieSecrets = None,
        *,
        decode: Callable[[str], str] = _decode,
    ) -> None:
        secrets = (secret,) if isinstance(secret, str) else tuple(secret or ())
        if secret is not None and (not secrets or any(not item for item in secrets)):
            raise TypeError("Cookie signing secrets must be nonempty")
        self._keys = tuple(web_utf8(item) for item in secrets)
        self._decode = decode

    def _unsign(self, signed: str) -> str | bool:
        value, dot, signature = signed.rpartition(".")
        if not dot or len(signature) != 43 or not signature.isascii():
            return False
        provided = signature.encode()
        for secret in self._keys:
            if hmac.compare_digest(cookie_mac(secret, value), provided):
                return value
        return False

    def parse(self, header: str) -> Cookies:
        """Return unsigned and verified signed cookie dictionaries."""
        plain, signed = {}, {}
        for pair in header.split(";"):
            name, equals, value = pair.partition("=")
            name = name.strip(" \t")
            if not equals or name in plain or name in signed:
                continue
            value = value.strip(" \t")
            if self._unquote and value.startswith('"') and value.endswith('"'):
                value = value[1:-1]
            try:
                value = self._decode(value)
            except Exception:
                if not self._recover_decode:
                    raise
            if self._keys and value.startswith("s:"):
                signed[name] = _json_cookie(self._unsign(value[2:]))
            else:
                plain[name] = _json_cookie(value)
        return plain, signed

    _unquote = True
    _recover_decode = True


class CookieParserMiddleware:
    """Publish parsed cookies on FastAPI request state."""

    def __init__(self, app: ASGIApp, *, parser: CookieParserProvider):
        self.app = app
        self.parser = parser

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            state = scope.setdefault("state", {})
            if "cookies" not in state:
                headers = Headers(scope=scope)
                state["cookies"], state["signed_cookies"] = self.parser.parse(
                    "; ".join(headers.getlist("cookie"))
                )
                if isinstance(self.parser, CookieSigningProvider):
                    state["cookie_key"] = self.parser.get_signing_key()
        await self.app(scope, receive, send)


class CookieParsers:
    """Bind default and per-route cookie parser factories to the application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_cookie_parser(self, parser: CookieParserProvider) -> None:
        self._bonds.bond(_PARSER, parser)

    def get_cookie_parser(self) -> CookieParserProvider:
        parser: object = self._bonds.require(_PARSER)
        if not isinstance(parser, CookieParserProvider):
            raise TypeError(
                "The cookie-parser bond must implement CookieParserProvider"
            )
        return parser

    def has_cookie_parser(self) -> bool:
        return self._bonds.is_bonded(_PARSER)

    def set_cookie_parser_factory(self, factory: CookieParserFactory) -> None:
        self._bonds.bond(_FACTORY, factory)

    def get_cookie_parser_factory(self) -> CookieParserFactory | None:
        factory = self._bonds.get(_FACTORY)
        if factory is not None and not callable(factory):
            raise TypeError("The cookie parser factory must be callable")
        return cast(CookieParserFactory, factory) if factory is not None else None

    def wrap(self, app: ASGIApp) -> ASGIApp:
        async def middleware(scope: Scope, receive: Receive, send: Send) -> None:
            await CookieParserMiddleware(app, parser=self.get_cookie_parser())(
                scope, receive, send
            )

        return middleware

    def create_cookie_parser_middleware(
        self,
        app: ASGIApp,
        secret: CookieSecrets = None,
        options: CookieParseOptions | None = None,
    ) -> ASGIApp:
        factory = self.get_cookie_parser_factory()
        if factory is None:
            raise LookupError("No cookie parser factory has been bonded")
        return CookieParserMiddleware(app, parser=factory(secret, options or {}))


def create_cookie_parser(
    secret: CookieSecrets, options: CookieParseOptions
) -> CookieParser:
    return CookieParser(secret, **options)
