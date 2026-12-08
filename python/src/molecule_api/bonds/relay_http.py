"""Molecule egress relay protocol with per-hop redirect handling."""

import base64
import json
import os
import re
from collections.abc import Callable
from http import HTTPStatus
from typing import Literal
from urllib.parse import parse_qsl

import httpx

from molecule_api.bond import BondRegistry
from molecule_api.bonds.native_http import (
    _REDACTED,
    _SENSITIVE_HEADERS,
    FetchHttp,
    _query_string,
    sanitize_request,
)
from molecule_api.config import parse_config_json
from molecule_api.http_client import BOND_TYPE, HttpError, HttpRequest
from molecule_api.security import web_utf8
from molecule_api.secrets import SecretDefinition

RELAY_URL_ENV = "MOLECULE_EGRESS_RELAY_URL"
RELAY_CREDENTIAL_ENV = "MOLECULE_EGRESS_CREDENTIAL"
_REDIRECTS = {301, 302, 303, 307, 308}
_EMPTY = {204, 205, 304}
_STATUS_PHRASES = {
    status: HTTPStatus(status).phrase
    for status in (
        200, 201, 202, 204, 206, 301, 302, 303, 304, 307, 308, 400, 401, 402,
        403, 404, 405, 409, 410, 413, 415, 422, 429, 500, 501, 502, 503, 504,
    )
}
_STATUS_PHRASES.update({413: "Content Too Large", 422: "Unprocessable Content"})
_BODY_HEADERS = {
    "content-type",
    "content-length",
    "content-encoding",
    "content-language",
}
_RELAY_HEADERS = {"x-relay-status", "x-relay-error"}
_CORS_HEADERS = {
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-expose-headers",
    "access-control-max-age",
}
type RelayErrorKind = Literal[
    "refused", "unavailable", "protocol", "redirect", "config", "unsupported"
]


class RelayError(HttpError):
    """A relay failure without an upstream HTTP response."""

    def __init__(
        self,
        kind: RelayErrorKind,
        message: str,
        request: HttpRequest,
        status: int | None = None,
    ) -> None:
        super().__init__(message, request, code=f"RELAY_{kind.upper()}")
        self.kind = kind
        self.status = status


def _origin(url: httpx.URL) -> tuple[str, str, int | None]:
    return url.scheme, url.host, url.port


def _authorization(credential: str) -> str:
    value = re.sub(r"^Basic\s+", "", credential.strip(), flags=re.IGNORECASE)
    if ":" in value:
        value = base64.b64encode(web_utf8(value)).decode("ascii")
    return f"Basic {value}"


def _refusal(
    response: httpx.Response,
    destination: httpx.URL,
    credential: str,
    authorization: str,
    headers: httpx.Headers,
    body: bytes | None,
) -> str:
    text = response.text
    try:
        data = response.json()
    except ValueError:
        data = None
    if isinstance(data, dict) and isinstance(data.get("error"), str):
        text = data["error"]
    sensitive = [credential, authorization, authorization.partition(" ")[2]]
    for name in _SENSITIVE_HEADERS:
        value = headers.get(name, "")
        sensitive.extend((value, value.partition(" ")[2]))
    sensitive.extend(value for _, value in parse_qsl(destination.query.decode("ascii")))
    if body:
        sensitive.extend(
            (
                body.decode("utf-8", errors="replace"),
                base64.b64encode(body).decode("ascii"),
            )
        )
    for value in sorted(set(filter(None, sensitive)), key=len, reverse=True):
        text = text.replace(value, _REDACTED)
    return (
        text.strip()
        or f"The egress relay refused the request (HTTP {response.status_code})."
    )


class RelayHttp(FetchHttp):
    """Send HTTP requests through a configured Molecule relay."""

    _caller_signal_owns_deadline = False

    secret_definitions = (
        SecretDefinition(
            RELAY_URL_ENV,
            "Molecule egress relay endpoint for outbound HTTP from a sandbox.",
            help_url="https://www.molecule.dev/packages/api-http-relay",
        ),
        SecretDefinition(
            RELAY_CREDENTIAL_ENV,
            "Project egress credential used by the relay to apply the project's egress policy.",
            help_url="https://www.molecule.dev/packages/api-http-relay",
        ),
    )

    def __init__(
        self,
        relay_url: str | None = None,
        credential: str | None = None,
        *,
        max_redirects: int = 5,
        bypass: Callable[[httpx.URL], bool] | None = None,
        instance: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__(instance=instance, transport=transport)
        if max_redirects < 0:
            raise ValueError("The redirect limit must be non-negative")
        self._relay_url = relay_url
        self._credential = credential
        self._max_redirects = max_redirects
        self._bypass = bypass

    def install(self, bonds: BondRegistry) -> Callable[[], None]:
        """Install the relay in an app and restore its previous client on removal."""
        self._config({"url": ""})
        previous = bonds.get(BOND_TYPE)
        bonds.bond(BOND_TYPE, self)
        installed = True

        def uninstall() -> None:
            nonlocal installed
            if not installed:
                return
            installed = False
            if bonds.get(BOND_TYPE) is not self:
                return
            if previous is None:
                bonds.unbond(BOND_TYPE)
            else:
                bonds.bond(BOND_TYPE, previous)

        return uninstall

    def _config(self, request: HttpRequest) -> tuple[httpx.URL, str]:
        relay_url = (
            self._relay_url
            if self._relay_url is not None
            else os.getenv(RELAY_URL_ENV, "")
        )
        credential = (
            self._credential
            if self._credential is not None
            else os.getenv(RELAY_CREDENTIAL_ENV, "")
        )
        if not relay_url:
            raise RelayError(
                "config",
                f"No egress relay URL is configured. Set {RELAY_URL_ENV} or pass relayUrl.",
                request,
            )
        if not credential.strip():
            raise RelayError(
                "config",
                f"No egress credential is configured. Set {RELAY_CREDENTIAL_ENV} or pass credential.",
                request,
            )
        try:
            url = httpx.URL(relay_url)
        except httpx.InvalidURL:
            raise RelayError(
                "config", f"{RELAY_URL_ENV} is not a valid URL.", request
            ) from None
        if url.scheme not in {"http", "https"} or not url.host or url.userinfo:
            raise RelayError(
                "config", f"{RELAY_URL_ENV} must be an HTTP(S) URL.", request
            )
        return url, credential

    def _url(self, request: HttpRequest) -> str:
        params = {
            name: "null" if value is None else value
            for name, value in request.get("params", {}).items()
        }
        return self._append_query(
            request.get("baseURL", "") + request["url"],
            _query_string(params, form_encoded=True),
        )

    def _payload(self, request: HttpRequest, headers: httpx.Headers) -> bytes | None:
        body = request.get("body")
        if body is None:
            return None
        if isinstance(body, (bytes, bytearray, memoryview)):
            return bytes(body)
        if isinstance(body, (str, dict, list, int, float, bool)):
            headers.setdefault("Content-Type", "application/json")
            if isinstance(body, str):
                return web_utf8(body)
            return json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8", errors="backslashreplace"
            )
        raise RelayError(
            "unsupported",
            "The egress relay requires a buffered request body.",
            sanitize_request(request),
        )

    def _data(self, response: httpx.Response, request: HttpRequest) -> object:
        if request.get("responseType", "json") == "json":
            try:
                text = response.content.decode("utf-8-sig", errors="replace")
                return parse_config_json(text) if text else None
            except (ValueError, RecursionError):
                return None
        return super()._data(response, request)

    async def _send(
        self,
        method: str,
        url: str,
        headers: httpx.Headers,
        body: bytes | str | None,
        options: HttpRequest,
        *,
        on_headers: Callable[[], None] | None = None,
    ) -> httpx.Response:
        destination = httpx.URL(url)
        request = sanitize_request(self._request_info(options, url))
        mode = options.get("redirect", "follow")
        if destination.scheme not in {"http", "https"} or not destination.host:
            return await self._send_direct(
                method, url, headers, body, follow_redirects=mode == "follow"
            )
        if destination.userinfo:
            raise RelayError(
                "unsupported", "The target URL cannot contain credentials.", request
            )
        relay_url, credential = self._config(request)
        at_relay = _origin(destination) == _origin(
            relay_url
        ) and destination.path.rstrip("/") == relay_url.path.rstrip("/")
        if at_relay or (self._bypass is not None and self._bypass(destination)):
            return await self._send_direct(
                method, url, headers, body, follow_redirects=mode == "follow"
            )
        if body is not None and method in {"GET", "HEAD"}:
            raise RelayError(
                "unsupported", "GET and HEAD requests cannot carry a body.", request
            )

        if isinstance(body, str):
            body = body.encode()
        authorization = _authorization(credential)
        for followed in range(self._max_redirects + 1):
            payload: dict[str, object] = {
                "url": str(destination),
                "method": method,
                "headers": dict(headers),
            }
            if body is not None:
                payload["bodyBase64"] = base64.b64encode(body).decode("ascii")
            try:
                response = await self._send_direct(
                    "POST",
                    str(relay_url),
                    httpx.Headers(
                        {
                            "Content-Type": "application/json",
                            "Authorization": authorization,
                        }
                    ),
                    json.dumps(payload, separators=(",", ":")),
                    follow_redirects=False,
                )
            except httpx.TimeoutException:
                raise
            except httpx.RequestError:
                raise RelayError(
                    "unavailable", "The egress relay could not be reached.", request
                ) from None
            if response.headers.get("x-relay-error") == "1":
                raise RelayError(
                    "refused",
                    _refusal(
                        response, destination, credential, authorization, headers, body
                    ),
                    request,
                    response.status_code,
                )
            if response.status_code != 200:
                raise RelayError(
                    "unavailable",
                    f"The egress relay answered HTTP {response.status_code} without a relay error; it may be down or the URL may be wrong.",
                    request,
                    response.status_code,
                )
            status = _upstream_status(response, request)
            location = response.headers.get("location")
            if status not in _REDIRECTS or location is None or mode == "manual":
                return httpx.Response(
                    status,
                    headers={
                        name: value
                        for name, value in response.headers.items()
                        if name not in _RELAY_HEADERS | _CORS_HEADERS
                    },
                    content=b""
                    if method == "HEAD" or status in _EMPTY
                    else response.content,
                    request=httpx.Request(method, destination),
                    extensions={"reason_phrase": _STATUS_PHRASES.get(status, "").encode()},
                )
            if mode == "error":
                raise RelayError(
                    "redirect",
                    f'The server answered with a redirect (HTTP {status}) and redirect is set to "error".',
                    request,
                )
            if followed == self._max_redirects:
                break
            try:
                following = destination.join(location)
            except httpx.InvalidURL:
                raise RelayError(
                    "redirect", "The redirect location is not a valid URL.", request
                ) from None
            if (
                following.scheme not in {"http", "https"}
                or not following.host
                or following.userinfo
            ):
                raise RelayError(
                    "redirect",
                    "The redirect location must be an HTTP(S) URL without credentials.",
                    request,
                )
            if status in {301, 302, 303} and method != "HEAD":
                method, body = "GET", None
                for header in _BODY_HEADERS:
                    headers.pop(header, None)
            if _origin(following) != _origin(destination):
                for header in _SENSITIVE_HEADERS:
                    headers.pop(header, None)
            destination = following
        raise RelayError(
            "redirect",
            f"Too many redirects (more than {self._max_redirects}).",
            request,
        )


def _upstream_status(response: httpx.Response, request: HttpRequest) -> int:
    value = response.headers.get("x-relay-status", "")
    if (
        len(value) == 3
        and value.isascii()
        and value.isdigit()
        and 200 <= int(value) <= 599
    ):
        return int(value)
    raise RelayError(
        "protocol",
        "The egress relay answered without a valid X-Relay-Status header.",
        request,
        response.status_code,
    )
