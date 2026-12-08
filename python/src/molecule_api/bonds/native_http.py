"""Native asynchronous transport for the fetch-style HTTP contracts."""

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping
from contextlib import nullcontext
from urllib.parse import quote, quote_plus, urlencode, urlsplit, urlunsplit

import httpx

from molecule_api.config import parse_config_json
from molecule_api.http_client import (
    HttpError,
    HttpMethod,
    HttpRequest,
    HttpRequestOptions,
    HttpResponse,
    QueryValue,
)
from molecule_api.js_values import js_string

_UNSET = object()
_REDACTED = "[REDACTED]"
_SENSITIVE_HEADERS = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
}


def _query_string(params: Mapping[str, QueryValue], *, form_encoded: bool) -> str:
    values = {
        key: js_string(value) for key, value in params.items() if value is not None
    }
    if form_encoded:
        return urlencode(values, quote_via=quote_plus, safe="*").replace("~", "%7E")
    return urlencode(values, quote_via=quote, safe="!'()*")


def _safe_url(url: str) -> str:
    try:
        parts = urlsplit(url)
    except ValueError:
        return _REDACTED
    return urlunsplit(
        (parts.scheme, parts.netloc.rsplit("@", 1)[-1], parts.path, "", "")
    )


def sanitize_request(request: HttpRequest) -> HttpRequest:
    """Remove credentials from failure metadata while preserving request shape."""
    safe = request.copy()
    safe["url"] = _safe_url(request["url"])
    if "baseURL" in safe:
        safe["baseURL"] = _safe_url(safe["baseURL"])
    if "body" in safe:
        safe["body"] = _REDACTED
    if "params" in safe:
        safe["params"] = {name: _REDACTED for name in safe["params"]}
    if "headers" in safe:
        safe["headers"] = {
            key: _REDACTED if key.lower() in _SENSITIVE_HEADERS else value
            for key, value in safe["headers"].items()
        }
    return safe


class NativeHttp:
    """Default HTTP client available when an application has no custom bond."""

    _caller_signal_owns_deadline = False
    _allow_non_fetch_requests = False
    _timeout_through_body = False

    def __init__(
        self,
        *,
        instance: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._instance = instance
        self._transport = transport

    def _url(self, request: HttpRequest) -> str:
        url = request.get("baseURL", "") + request["url"]
        query = _query_string(request.get("params", {}), form_encoded=False)
        return self._append_query(url, query)

    @staticmethod
    def _append_query(url: str, query: str) -> str:
        if not query:
            return url
        address, fragment, suffix = url.partition("#")
        separator = "&" if "?" in address else "?"
        return f"{address}{separator}{query}{fragment}{suffix}"

    def _request_info(self, request: HttpRequest, url: str) -> HttpRequest:
        return {"url": url}

    def _payload(
        self, request: HttpRequest, headers: httpx.Headers
    ) -> bytes | str | None:
        body = request.get("body")
        if isinstance(body, str):
            headers.setdefault("Content-Type", "text/plain;charset=UTF-8")
            return body
        if isinstance(body, (dict, list, tuple)):
            headers.setdefault("Content-Type", "application/json")
            return json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8", "backslashreplace"
            )
        return None

    def _data(self, response: httpx.Response, request: HttpRequest) -> object:
        text = response.content.decode("utf-8-sig", errors="replace")
        if request.get("responseType") == "text":
            return text
        if response.status_code == 204 or response.headers.get("content-length") == "0":
            return None
        try:
            return parse_config_json(text)
        except (ValueError, RecursionError):
            return None

    async def request(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._execute({**(options or {}), "url": url})

    async def _execute(self, options: HttpRequest) -> HttpResponse:
        url = self._url(options)
        request = self._request_info(options, url)
        safe_request = sanitize_request(request)
        timeout = options.get("timeout", 0)
        signal = options.get("signal")
        if signal is not None and self._caller_signal_owns_deadline:
            timeout = 0
        headers = httpx.Headers(options.get("headers"))
        method = options.get("method", "GET")

        try:
            body = self._payload(options, headers)
            async with asyncio.timeout(
                timeout / 1000 if timeout > 0 else None
            ) as limit:
                on_headers = (
                    None
                    if self._timeout_through_body or limit.when() is None
                    else lambda: limit.reschedule(None)
                )
                reply = await self._wait(
                    lambda: self._send(
                        method, url, headers, body, options, on_headers=on_headers
                    ),
                    signal,
                    safe_request,
                )
        except (TimeoutError, httpx.TimeoutException):
            message = (
                f"Request timed out after {timeout:g}ms"
                if timeout
                else "Request timed out"
            )
            raise HttpError(
                message, safe_request, code="ETIMEDOUT", is_timeout=True
            ) from None
        except (httpx.RequestError, httpx.InvalidURL):
            raise HttpError(
                "HTTP request failed", safe_request, code="REQUEST_FAILED"
            ) from None

        status = reply.status_code
        reason = reply.reason_phrase
        response: HttpResponse = {
            "status": status,
            "statusText": reason,
            "headers": dict(reply.headers),
            "data": self._data(reply, options),
            "request": request,
        }
        if not reply.is_success:
            response["request"] = safe_request
            response["headers"] = {
                name: _REDACTED if name.lower() in _SENSITIVE_HEADERS else value
                for name, value in response["headers"].items()
            }
            raise HttpError(f"HTTP {status}: {reason}", safe_request, response=response)
        return response

    async def _wait(
        self,
        send: Callable[[], Awaitable[httpx.Response]],
        signal: asyncio.Event | None,
        request: HttpRequest,
    ) -> httpx.Response:
        if signal is None:
            return await send()
        if signal.is_set():
            raise HttpError(
                "Request aborted", request, code="ABORT_ERR", is_aborted=True
            )
        pending = asyncio.ensure_future(send())
        aborted = asyncio.create_task(signal.wait())
        try:
            await asyncio.wait((pending, aborted), return_when=asyncio.FIRST_COMPLETED)
            if aborted.done():
                raise HttpError(
                    "Request aborted", request, code="ABORT_ERR", is_aborted=True
                )
            return await pending
        finally:
            pending.cancel()
            aborted.cancel()
            await asyncio.gather(pending, aborted, return_exceptions=True)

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
        if not self._allow_non_fetch_requests:
            error = None
            if body is not None and method in {"GET", "HEAD"}:
                error = f"{method} requests cannot include a body."
            elif httpx.URL(url).userinfo:
                error = "The request URL cannot include credentials."
            if error:
                raise HttpError(
                    error,
                    sanitize_request(self._request_info(options, url)),
                    code="REQUEST_FAILED",
                )
        redirect = options.get("redirect", "follow")
        reply = await self._send_direct(
            method,
            url,
            headers,
            body,
            follow_redirects=redirect == "follow",
            on_headers=on_headers,
        )
        if (
            redirect == "error"
            and not self._allow_non_fetch_requests
            and reply.has_redirect_location
        ):
            raise HttpError(
                "HTTP request failed",
                sanitize_request(self._request_info(options, url)),
                code="REQUEST_FAILED",
            )
        return reply

    async def _send_direct(
        self,
        method: str,
        url: str,
        headers: httpx.Headers,
        body: bytes | str | None,
        *,
        follow_redirects: bool,
        on_headers: Callable[[], None] | None = None,
    ) -> httpx.Response:
        context = (
            nullcontext(self._instance)
            if self._instance is not None
            else httpx.AsyncClient(timeout=None, transport=self._transport)
        )
        async with (
            context as client,
            client.stream(
                method,
                url,
                headers=headers,
                content=body,
                follow_redirects=follow_redirects,
            ) as response,
        ):
            if on_headers is not None:
                on_headers()
            await response.aread()
            return response

    async def _verb(
        self,
        method: HttpMethod,
        url: str,
        options: HttpRequestOptions | None,
        body: object = _UNSET,
    ) -> HttpResponse:
        request: HttpRequestOptions = {**(options or {}), "method": method}
        if body is not _UNSET:
            request["body"] = body
        return await self.request(url, request)

    async def get(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._verb("GET", url, options)

    async def post(
        self, url: str, body: object = _UNSET, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._verb("POST", url, options, body)

    async def put(
        self, url: str, body: object = _UNSET, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._verb("PUT", url, options, body)

    async def patch(
        self, url: str, body: object = _UNSET, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._verb("PATCH", url, options, body)

    async def delete(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self._verb("DELETE", url, options)


class FetchHttp(NativeHttp):
    """Fetch bond supporting binary results and strict JSON decoding."""

    _caller_signal_owns_deadline = True
    _timeout_through_body = True

    def _url(self, request: HttpRequest) -> str:
        url = request.get("baseURL", "") + request["url"]
        return self._append_query(
            url, _query_string(request.get("params", {}), form_encoded=True)
        )

    def _request_info(self, request: HttpRequest, url: str) -> HttpRequest:
        return {**request, "url": url}

    def _payload(
        self, request: HttpRequest, headers: httpx.Headers
    ) -> bytes | str | None:
        headers.setdefault("Content-Type", "application/json")
        if "body" not in request:
            return None
        body = request["body"]
        return (
            body
            if isinstance(body, str)
            else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8", "backslashreplace"
            )
        )

    def _data(self, response: httpx.Response, request: HttpRequest) -> object:
        match request.get("responseType", "json"):
            case "text":
                return response.content.decode("utf-8-sig", errors="replace")
            case "blob" | "arraybuffer":
                return response.content
            case _:
                try:
                    text = response.content.decode("utf-8-sig", errors="replace")
                    return parse_config_json(text) if text else None
                except (ValueError, RecursionError):
                    raise HttpError(
                        "Invalid JSON response.",
                        sanitize_request(
                            self._request_info(request, str(response.request.url))
                        ),
                        code="INVALID_JSON",
                    ) from None


default_client = NativeHttp()
