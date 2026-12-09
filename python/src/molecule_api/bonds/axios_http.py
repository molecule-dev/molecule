"""Axios-compatible HTTP defaults, interceptors, and error mapping."""

import json
from collections.abc import Callable, Mapping
from inspect import isawaitable
from secrets import token_hex
from urllib.parse import urlencode, urlsplit

import httpx

from molecule_api.bonds.native_http import FetchHttp
from molecule_api.bonds.native_http import sanitize_request as sanitize_request_options
from molecule_api.config import parse_config_json
from molecule_api.http_client import (
    ErrorInterceptor,
    HttpError,
    HttpRequest,
    HttpRequestOptions,
    HttpResponse,
    RequestInterceptor,
    ResponseInterceptor,
)
from molecule_api.js_values import js_string, js_trim


def _register[T](interceptors: list[T], interceptor: T) -> Callable[[], None]:
    interceptors.append(interceptor)
    removed = False

    def remove() -> None:
        nonlocal removed
        if not removed:
            interceptors.remove(interceptor)
            removed = True

    return remove


_CONFIG_DEFAULTS = {"baseURL", "headers", "timeout"}
_BODY_METHODS = {"POST", "PUT", "PATCH"}


def _form_pairs(
    value: Mapping | list | tuple, prefix: str = ""
) -> list[tuple[str, str]]:
    pairs = []
    fields = value.items() if isinstance(value, Mapping) else enumerate(value)
    for name, item in fields:
        if item is None:
            continue
        key = f"{prefix}[{name}]" if prefix else js_trim(str(name))
        if not prefix and isinstance(item, (list, tuple)) and all(
            not isinstance(entry, (Mapping, list, tuple)) for entry in item
        ):
            key = key if key.endswith("[]") else f"{key}[]"
            pairs.extend((key, js_string(entry)) for entry in item if entry is not None)
        elif isinstance(item, (Mapping, list, tuple)):
            pairs.extend(_form_pairs(item, key))
        else:
            pairs.append((key, js_string(item)))
    return pairs


class AxiosHttp(FetchHttp):
    """Provide an isolated, configurable HTTP client with Axios-style hooks."""

    _allow_non_fetch_requests = True
    _caller_signal_owns_deadline = False

    def __init__(
        self,
        defaults: HttpRequestOptions | None = None,
        *,
        instance: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__(instance=instance, transport=transport)
        self._defaults = {
            key: value for key, value in (defaults or {}).items() if key in _CONFIG_DEFAULTS
        }
        self._request_interceptors: list[RequestInterceptor] = []
        self._response_interceptors: list[ResponseInterceptor] = []
        self._error_interceptors: list[ErrorInterceptor] = []

    def create(self, defaults: HttpRequestOptions) -> "AxiosHttp":
        return AxiosHttp(
            {**self._defaults, **defaults},
            instance=self._instance,
            transport=self._transport,
        )

    def add_request_interceptor(
        self, interceptor: RequestInterceptor
    ) -> Callable[[], None]:
        return _register(self._request_interceptors, interceptor)

    def add_response_interceptor(
        self, interceptor: ResponseInterceptor
    ) -> Callable[[], None]:
        return _register(self._response_interceptors, interceptor)

    def add_error_interceptor(
        self, interceptor: ErrorInterceptor
    ) -> Callable[[], None]:
        return _register(self._error_interceptors, interceptor)

    def _url(self, request: HttpRequest) -> str:
        url = request["url"]
        base = request.get("baseURL")
        if base and not (urlsplit(url).scheme or url.startswith("//")):
            url = f"{base.rstrip('/')}/{url.lstrip('/')}"
        query = urlencode(_form_pairs(request.get("params", {})), safe="!'()*:$,")
        return self._append_query(url.split("#", 1)[0], query) if query else url

    def _request_info(self, request: HttpRequest, url: str) -> HttpRequest:
        return request.copy()

    def _data(self, response: httpx.Response, request: HttpRequest) -> object:
        response_type = request.get("responseType")
        if response_type == "arraybuffer":
            return response.content
        text = response.content.decode("utf-8-sig", errors="replace")
        if response_type in ("text", "blob") or not text:
            return text
        try:
            return parse_config_json(text)
        except (ValueError, RecursionError):
            return text

    def _payload(
        self, request: HttpRequest, headers: httpx.Headers
    ) -> bytes | str | None:
        body = request.get("body")
        content_type = headers.get("Content-Type", "")
        if isinstance(body, bytes):
            payload = body
        elif isinstance(body, (Mapping, list, tuple)) and (
            "application/x-www-form-urlencoded" in content_type
        ):
            payload = urlencode(_form_pairs(body), safe="*-._").replace("~", "%7E")
        elif isinstance(body, (Mapping, list, tuple)) and "multipart/form-data" in content_type:
            fields = [(name, (None, value)) for name, value in _form_pairs(body)]
            if fields:
                multipart = httpx.Request("POST", "http://encoding.invalid", files=fields)
                headers["Content-Type"] = multipart.headers["content-type"]
                payload = multipart.read()
            else:
                boundary = token_hex(16)
                headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
                payload = f"--{boundary}--\r\n".encode()
        elif isinstance(body, (Mapping, list, tuple)) or (
            "body" in request and "application/json" in content_type
        ):
            headers.setdefault("Content-Type", "application/json")
            if isinstance(body, str):
                try:
                    parse_config_json(body)
                except (ValueError, RecursionError):
                    pass
                else:
                    return js_trim(body)
            payload = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
        elif isinstance(body, str) or not body:
            payload = body if isinstance(body, str) else None
        else:
            raise HttpError(
                "Data after transformation must be a string, an ArrayBuffer, a Buffer, or a Stream",
                sanitize_request_options(request),
                code="ERR_BAD_REQUEST",
            )
        if request.get("method") in _BODY_METHODS:
            headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
        return payload

    async def request(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        reported: HttpRequest = {"url": url, **(options or {})}
        for interceptor in tuple(self._request_interceptors):
            intercept = interceptor(reported)
            reported = await intercept if isawaitable(intercept) else intercept

        defaults = {} if self._instance is not None else self._defaults
        effective: HttpRequest = {**defaults, **reported}
        headers = httpx.Headers(defaults.get("headers"))
        headers.update(reported.get("headers", {}))
        headers.setdefault("Accept", "application/json, text/plain, */*")
        effective["headers"] = dict(headers)
        try:
            response = await self._execute(effective)
            response["request"] = reported
            for hook in tuple(self._response_interceptors):
                result = hook(response)
                response = await result if isawaitable(result) else result
            return response
        except HttpError as error:
            failure = self._convert_error(error, reported, effective.get("timeout"))
        except Exception:  # noqa: BLE001 - prevent client and hook failures exposing request data.
            failure = HttpError(
                "HTTP request processing failed", sanitize_request_options(reported)
            )
        for error_hook in tuple(self._error_interceptors):
            next_error = error_hook(failure)
            failure = await next_error if isawaitable(next_error) else next_error
        raise failure from None

    @staticmethod
    def _convert_error(
        error: HttpError, reported: HttpRequest, timeout: float | None
    ) -> HttpError:
        message = str(error)
        code = error.code
        request = sanitize_request_options(reported)
        response = None
        if error.isTimeout:
            code = "ECONNABORTED"
            message = f"timeout of {timeout:g}ms exceeded" if timeout else "timeout exceeded"
        elif error.isAborted:
            code, message = "ERR_CANCELED", "canceled"
        elif error.response:
            status = error.response["status"]
            code = "ERR_BAD_REQUEST" if 400 <= status < 500 else "ERR_BAD_RESPONSE"
            message = f"Request failed with status code {status}"
            response = {**error.response, "request": request}
        return HttpError(
            message,
            request,
            response=response,
            code=code,
            is_aborted=error.isAborted,
            is_timeout=error.isTimeout,
        )
