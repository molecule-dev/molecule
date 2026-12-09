"""Molecule's outbound HTTP contract and application-scoped client accessor."""

from asyncio import Event
from collections.abc import Awaitable, Callable, Mapping
from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "http-client"
_MISSING_BODY = object()
type HttpMethod = Literal["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
type QueryValue = str | int | float | bool | None


class HttpRequestOptions(TypedDict, total=False):
    method: HttpMethod
    headers: Mapping[str, str]
    body: object
    params: Mapping[str, QueryValue]
    timeout: float
    baseURL: str
    credentials: Literal["omit", "same-origin", "include"]
    responseType: Literal["json", "text", "blob", "arraybuffer"]
    redirect: Literal["follow", "manual", "error"]
    signal: Event


class HttpRequest(HttpRequestOptions):
    url: str


class HttpResponse(TypedDict):
    status: int
    statusText: str
    headers: dict[str, str]
    data: object
    request: HttpRequest


class HttpError(Exception):
    """An outbound request failure with structured, redacted request metadata."""

    def __init__(
        self,
        message: str,
        request: HttpRequest,
        *,
        response: HttpResponse | None = None,
        code: str | None = None,
        is_aborted: bool = False,
        is_timeout: bool = False,
    ) -> None:
        super().__init__(message)
        self.request = request
        self.response = response
        self.code = code
        self.isAborted = is_aborted
        self.isTimeout = is_timeout


type RequestInterceptor = Callable[[HttpRequest], Awaitable[HttpRequest] | HttpRequest]
type ResponseInterceptor = Callable[
    [HttpResponse], Awaitable[HttpResponse] | HttpResponse
]
type ErrorInterceptor = Callable[[HttpError], Awaitable[HttpError] | HttpError]


@runtime_checkable
class HttpClient(Protocol):
    async def request(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...
    async def get(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...
    async def post(
        self, url: str, body: object = None, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...
    async def put(
        self, url: str, body: object = None, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...
    async def patch(
        self, url: str, body: object = None, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...
    async def delete(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse: ...


@runtime_checkable
class HttpClientFactory(Protocol):
    """Optional factory for a client with isolated defaults."""

    def create(self, defaults: HttpRequestOptions) -> HttpClient: ...


@runtime_checkable
class HttpClientInterceptors(Protocol):
    """Optional interception hooks whose return values remove the hooks."""

    def add_request_interceptor(
        self, interceptor: RequestInterceptor
    ) -> Callable[[], None]: ...
    def add_response_interceptor(
        self, interceptor: ResponseInterceptor
    ) -> Callable[[], None]: ...
    def add_error_interceptor(
        self, interceptor: ErrorInterceptor
    ) -> Callable[[], None]: ...


class Http:
    """Use the active HTTP bond or the built-in fetch-compatible client."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_client(self, client: HttpClient) -> None:
        self.bonds.bond(BOND_TYPE, client)

    def has_client(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_client(self) -> HttpClient:
        if self.has_client():
            return self.bonds.require(BOND_TYPE, as_type=HttpClient)
        from molecule_api.bonds.native_http import default_client

        return default_client

    async def request(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self.get_client().request(url, options)

    async def get(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self.get_client().get(url, options)

    async def post(
        self,
        url: str,
        body: object = _MISSING_BODY,
        options: HttpRequestOptions | None = None,
    ) -> HttpResponse:
        if body is _MISSING_BODY:
            return await self.get_client().post(url, options=options)
        return await self.get_client().post(url, body, options)

    async def put(
        self,
        url: str,
        body: object = _MISSING_BODY,
        options: HttpRequestOptions | None = None,
    ) -> HttpResponse:
        if body is _MISSING_BODY:
            return await self.get_client().put(url, options=options)
        return await self.get_client().put(url, body, options)

    async def patch(
        self,
        url: str,
        body: object = _MISSING_BODY,
        options: HttpRequestOptions | None = None,
    ) -> HttpResponse:
        if body is _MISSING_BODY:
            return await self.get_client().patch(url, options=options)
        return await self.get_client().patch(url, body, options)

    async def delete(
        self, url: str, options: HttpRequestOptions | None = None
    ) -> HttpResponse:
        return await self.get_client().delete(url, options)
