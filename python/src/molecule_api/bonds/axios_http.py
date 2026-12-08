"""Axios-compatible HTTP defaults, interceptors, and error mapping."""

import json
from collections.abc import Callable, Mapping
from inspect import isawaitable
from urllib.parse import urlsplit

import httpx

from molecule_api.bonds.native_http import FetchHttp, _query_string
from molecule_api.bonds.native_http import sanitize_request as sanitize_request_options
from molecule_api.http_client import (
    ErrorInterceptor,
    HttpError,
    HttpRequest,
    HttpRequestOptions,
    HttpResponse,
    RequestInterceptor,
    ResponseInterceptor,
)


def _register[T](interceptors: list[T], interceptor: T) -> Callable[[], None]:
    interceptors.append(interceptor)
    removed = False

    def remove() -> None:
        nonlocal removed
        if not removed:
            interceptors.remove(interceptor)
            removed = True

    return remove


class AxiosHttp(FetchHttp):
    """Provide an isolated, configurable HTTP client with Axios-style hooks."""

    _allow_non_fetch_requests = True

    def __init__(
        self,
        defaults: HttpRequestOptions | None = None,
        *,
        instance: httpx.AsyncClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__(instance=instance, transport=transport)
        self._defaults = (defaults or {}).copy()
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
        return self._append_query(
            url, _query_string(request.get("params", {}), form_encoded=True)
        )

    def _request_info(self, request: HttpRequest, url: str) -> HttpRequest:
        return request.copy()

    def _data(self, response: httpx.Response, request: HttpRequest) -> object:
        match request.get("responseType"):
            case "text":
                return response.text
            case "blob" | "arraybuffer":
                return response.content
            case _:
                try:
                    return response.json()
                except ValueError:
                    return response.text

    def _payload(
        self, request: HttpRequest, headers: httpx.Headers
    ) -> bytes | str | None:
        body = request.get("body")
        if isinstance(body, (bytes, str)):
            if request.get("method") in ("POST", "PUT", "PATCH"):
                headers.setdefault("Content-Type", "application/x-www-form-urlencoded")
            return body
        if isinstance(
            body, Mapping
        ) and "application/x-www-form-urlencoded" in headers.get("Content-Type", ""):
            return _query_string(body, form_encoded=True)
        if isinstance(body, (dict, list)) or "application/json" in headers.get(
            "Content-Type", ""
        ):
            headers.setdefault("Content-Type", "application/json")
            return json.dumps(body, separators=(",", ":"), ensure_ascii=False)
        return None

    async def request(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        base: HttpRequest = {**self._defaults, **(options or {}), "url": url}
        headers = httpx.Headers(self._defaults.get("headers"))
        headers.update((options or {}).get("headers", {}))
        if headers:
            base["headers"] = dict(headers)
        for interceptor in tuple(self._request_interceptors):
            intercept = interceptor(base)
            base = await intercept if isawaitable(intercept) else intercept

        try:
            response = await self._execute(base)
            for hook in tuple(self._response_interceptors):
                result = hook(response)
                response = await result if isawaitable(result) else result
            return response
        except HttpError as error:
            failure = self._convert_error(error)
        except Exception:  # noqa: BLE001 - prevent underlying client or hook failures leaking request data
            failure = HttpError(
                "HTTP request processing failed", sanitize_request_options(base)
            )
        for error_hook in tuple(self._error_interceptors):
            next_error = error_hook(failure)
            failure = await next_error if isawaitable(next_error) else next_error
        raise failure from None

    @staticmethod
    def _convert_error(error: HttpError) -> HttpError:
        if error.isTimeout:
            code = "ECONNABORTED"
        elif error.isAborted:
            code = "ERR_CANCELED"
        elif error.response:
            code = (
                "ERR_BAD_REQUEST"
                if error.response["status"] < 500
                else "ERR_BAD_RESPONSE"
            )
        else:
            code = error.code
        return HttpError(
            str(error),
            error.request,
            response=error.response,
            code=code,
            is_aborted=error.isAborted,
            is_timeout=error.isTimeout,
        )
