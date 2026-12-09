"""Resolve authorized tenant IDs into request-local scopes and an in-memory registry."""

import logging
from collections.abc import Awaitable, Callable, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from inspect import isawaitable
from uuid import uuid4

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from molecule_api.multi_tenancy import CreateTenant, Tenant, TenantMiddleware

_logger = logging.getLogger(__name__)
_UNSCOPED = object()
type TenantIds = str | Sequence[str] | None
type TenantResolver = Callable[[Request], TenantIds | Awaitable[TenantIds]]


class SchemaTenancy:
    def __init__(
        self,
        *,
        tenant_header: str = "x-tenant-id",
        default_tenant_id: str | None = None,
        resolve_authorized_tenant_ids: TenantResolver | None = None,
        allow_unauthorized_tenant_header: bool = False,
    ) -> None:
        self._header = tenant_header
        self._default = default_tenant_id
        self._resolve = resolve_authorized_tenant_ids
        self._allow_header = allow_unauthorized_tenant_header
        self._scope: ContextVar[object] = ContextVar(
            "molecule_tenancy", default=_UNSCOPED
        )
        self._tenants: dict[str, Tenant] = {}

    @contextmanager
    def run_with_tenant(self, tenant_id: str) -> Iterator[None]:
        token = self._scope.set(tenant_id)
        try:
            yield
        finally:
            self._scope.reset(token)

    def set_tenant(self, tenant_id: str) -> None:
        if self._scope.get() is _UNSCOPED:
            raise RuntimeError(
                "Set the tenant inside tenant middleware or a run_with_tenant() scope."
            )
        self._scope.set(tenant_id)

    def get_tenant(self) -> str | None:
        tenant_id = self._scope.get()
        return tenant_id if isinstance(tenant_id, str) else None

    async def create_tenant(self, tenant: CreateTenant) -> Tenant:
        now = datetime.now(UTC)
        created = Tenant(
            uuid4().hex, tenant["name"], "active", now, now, tenant.get("metadata")
        )
        self._tenants[created.id] = created
        return created

    async def delete_tenant(self, tenant_id: str) -> None:
        if self._tenants.pop(tenant_id, None) is None:
            raise LookupError(f"Tenant not found: {tenant_id}")
        if self.get_tenant() == tenant_id:
            self._scope.set(None)

    async def list_tenants(self) -> list[Tenant]:
        return list(self._tenants.values())

    async def _authorize(self, request: Request, tenant_id: str) -> JSONResponse | None:
        if self._resolve is None:
            if not self._allow_header:
                return JSONResponse(
                    {
                        "error": f"Tenant header '{self._header}' cannot be honored: no tenant authorization is configured."
                    },
                    status_code=403,
                )
        else:
            try:
                allowed = self._resolve(request)
                result = await allowed if isawaitable(allowed) else allowed
                ids = (result,) if isinstance(result, str) else result or ()
                if tenant_id not in ids:
                    return JSONResponse(
                        {"error": f"Not authorized for tenant: {tenant_id}"},
                        status_code=403,
                    )
            except Exception as error:  # noqa: BLE001 - resolve failures must deny the requested scope
                _logger.warning(
                    "Tenant authorization failed (%s).", type(error).__name__
                )
                return JSONResponse(
                    {"error": "Internal server error."}, status_code=500
                )
        tenant = self._tenants.get(tenant_id)
        if tenant is None:
            return JSONResponse(
                {"error": f"Tenant not found: {tenant_id}"}, status_code=404
            )
        if tenant.status != "active":
            return JSONResponse(
                {"error": f"Tenant is not active: {tenant_id}"}, status_code=403
            )
        return None

    def get_tenant_middleware(self) -> TenantMiddleware:
        def middleware(app: ASGIApp) -> ASGIApp:
            async def handle(scope: Scope, receive: Receive, send: Send) -> None:
                if scope["type"] != "http":
                    await app(scope, receive, send)
                    return
                request = Request(scope, receive)
                header_id = request.headers.get(self._header)
                response = None
                if header_id:
                    response = await self._authorize(request, header_id)
                elif not self._default:
                    response = JSONResponse(
                        {"error": f"Missing required header: {self._header}"},
                        status_code=400,
                    )
                if response is not None:
                    await response(scope, receive, send)
                    return
                tenant_id = header_id or self._default
                assert tenant_id is not None
                with self.run_with_tenant(tenant_id):
                    await app(scope, receive, send)

            return handle

        return middleware
