"""Molecule cookie parsing and Express-compatible signed cookie verification."""

import base64
import hmac
import json
import re
from collections.abc import Callable, Sequence
from urllib.parse import unquote

from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send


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


class CookieParser:
    """Parse ordinary cookies and verify signed cookies with rotatable keys."""

    def __init__(
        self,
        secret: str | Sequence[str] | None = None,
        *,
        decode: Callable[[str], str] = _decode,
    ) -> None:
        secrets = (secret,) if isinstance(secret, str) else tuple(secret or ())
        if secret is not None and (not secrets or any(not item for item in secrets)):
            raise TypeError("Cookie signing secrets must be nonempty")
        self._keys = tuple(item.encode() for item in secrets)
        self._decode = decode

    def _unsign(self, signed: str) -> str | bool:
        value, dot, signature = signed.rpartition(".")
        if not dot or len(signature) != 43 or not signature.isascii():
            return False
        text = value.encode()
        provided = signature.encode()
        for secret in self._keys:
            expected = base64.b64encode(hmac.digest(secret, text, "sha256")).rstrip(
                b"="
            )
            if hmac.compare_digest(expected, provided):
                return value
        return False

    def parse(self, header: str) -> tuple[dict[str, object], dict[str, object]]:
        """Return unsigned and verified signed cookie dictionaries."""
        plain, signed = {}, {}
        for pair in header.split(";"):
            name, equals, value = pair.partition("=")
            name = name.strip(" \t")
            if not equals or name in plain or name in signed:
                continue
            value = value.strip(" \t")
            if value.startswith('"') and value.endswith('"'):
                value = value[1:-1]
            try:
                value = self._decode(value)
            except Exception:
                # Preserve the wire value when a custom decoder rejects it.
                pass
            if self._keys and value.startswith("s:"):
                signed[name] = _json_cookie(self._unsign(value[2:]))
            else:
                plain[name] = _json_cookie(value)
        return plain, signed


class CookieParserMiddleware:
    """Publish parsed cookies on FastAPI request state."""

    def __init__(self, app: ASGIApp, *, parser: CookieParser):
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
        await self.app(scope, receive, send)
