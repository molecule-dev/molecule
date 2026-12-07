"""Device-backed session resolution, JWT responses, and auth cookie policy."""

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from fastapi import Request, Response
from starlette.requests import cookie_parser

from molecule_api.database import DataStore
from molecule_api.http import ApiError
from molecule_api.security import TokenProvider

if TYPE_CHECKING:
    from molecule_api.realtime import JoinRequest

_AUTH_HEADER = re.compile(r"([!#$%&'*+\-.^_`|~0-9A-Za-z]+) +(.+)")


@dataclass(frozen=True)
class AuthOptions:
    """Auth scheme and browser cookie settings for one API mount."""

    scheme: str = "Bearer"
    allow_cookie_session: bool | None = None
    secure: bool = False
    trusted_origins: tuple[str, ...] = ()
    lifetime: int = 604800

    @property
    def cookies(self) -> bool:
        """Use cookies for bearer routes unless the project specifies a policy."""
        if self.allow_cookie_session is not None:
            return self.allow_cookie_session
        return self.scheme.lower() == "bearer"

    def cookie_name(self, base: str) -> str:
        """Scope production auth credentials to the application host."""
        return f"__Host-{base}" if self.secure else base


DEFAULT_AUTH_OPTIONS = AuthOptions()


@dataclass(frozen=True)
class Session:
    """A verified user and the active device that owns the credential."""

    user_id: str
    device_id: str
    header_token: str | None
    claims: Mapping[str, object] = field(
        default_factory=dict, repr=False, compare=False
    )

    def has_admin_claim(self, permission: str) -> bool:
        """Check general and resource-specific grants from verified claims."""
        claims = self.claims
        roles, permissions = claims.get("roles"), claims.get("permissions")
        return (
            claims.get("isAdmin") is True
            or claims.get("role") == "admin"
            or (isinstance(roles, list) and "admin" in roles)
            or (
                isinstance(permissions, list)
                and ("admin" in permissions or permission in permissions)
            )
        )


def unauthorized() -> ApiError:
    """Return the standard authentication error."""
    return ApiError(401, "resource.error.unauthorized", "Unauthorized.")


def resource_id(value: object) -> str | None:
    """Normalize an identifier that is safe to pass to either database bond."""
    if not isinstance(value, str):
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


class Sessions:
    """Resolve client sessions through the current device table state."""

    def __init__(
        self, store: DataStore, tokens: TokenProvider, options: AuthOptions
    ) -> None:
        self.store = store
        self.tokens = tokens
        self.options = options

    @staticmethod
    def claims(user_id: str, device_id: str) -> dict[str, str]:
        """Create the claims accepted by the upstream user middleware."""
        return {"id": str(uuid4()), "userId": user_id, "deviceId": device_id}

    def issue(self, claims: Mapping[str, str]) -> str:
        """Issue a credential tied to the user's active device."""
        return self.tokens.sign(claims, self.options.lifetime)

    def _bearer(self, header: object) -> str | None:
        match = (
            _AUTH_HEADER.fullmatch(header.strip()) if isinstance(header, str) else None
        )
        accepted = {"bearer", "token", self.options.scheme.lower()}
        return match[2].strip() if match and match[1].lower() in accepted else None

    async def authenticate(self, request: Request) -> Session:
        """Resolve a header or an allowed cookie, and reject revoked sessions immediately."""
        header_token = self._bearer(request.headers.get("authorization"))
        token = header_token
        if token is None and self.options.cookies and self._allows_cookie(request):
            token = request.cookies.get(self.options.cookie_name("token"))
        return await self._authenticate_token(token, header_token)

    async def authenticate_realtime(self, request: "JoinRequest") -> Session:
        """Resolve the active device behind a transport's fixed handshake."""
        headers, auth = request.get("headers", {}), request["auth"]
        raw = auth.get("token")
        header_token = self._bearer(headers.get("authorization")) or self._bearer(
            auth.get("authorization")
        )
        if header_token is None and isinstance(raw, str):
            header_token = raw
        token = header_token
        origin = headers.get("origin")
        cookie = headers.get("cookie")
        trusted = isinstance(origin, str) and origin in self.options.trusted_origins
        if (
            token is None
            and self.options.cookies
            and isinstance(cookie, str)
            and (trusted or headers.get("sec-fetch-site") == "same-origin")
        ):
            token = cookie_parser(cookie).get(self.options.cookie_name("token"))
        return await self._authenticate_token(token, header_token)

    async def _authenticate_token(
        self, token: str | None, header_token: str | None
    ) -> Session:
        if not token:
            raise unauthorized()
        claims = self.tokens.verify(token)
        if not claims:
            raise unauthorized()
        user_id = resource_id(claims.get("userId"))
        device_id = resource_id(claims.get("deviceId"))
        if (
            not user_id
            or not device_id
            or not await self.store.find_one("devices", id=device_id, userId=user_id)
        ):
            raise unauthorized()
        return Session(user_id, device_id, header_token, MappingProxyType(dict(claims)))

    async def viewer(self, request: Request) -> str | None:
        """Return the optional session user for a public route."""
        try:
            return (await self.authenticate(request)).user_id
        except ApiError as error:
            if error.status == 401:
                return None
            raise

    def _allows_cookie(self, request: Request) -> bool:
        if request.method in {"GET", "HEAD", "OPTIONS"}:
            return True
        site = request.headers.get("sec-fetch-site", "").strip().lower()
        origin = request.headers.get("origin", "")
        return site in {"", "none", "same-origin"} or bool(
            origin and origin in self.options.trusted_origins
        )

    def write(self, response: Response, token: str, session_id: str) -> None:
        """Return the authorization header and the configured browser credentials."""
        response.headers["Authorization"] = f"{self.options.scheme} {token}"
        if self.options.cookies:
            for name, value, http_only in (
                (self.options.cookie_name("token"), token, True),
                (self.options.cookie_name("sessionId"), session_id, True),
                ("mol_auth", "1", False),
            ):
                response.set_cookie(
                    name,
                    value,
                    max_age=self.options.lifetime,
                    path="/",
                    httponly=http_only,
                    secure=self.options.secure,
                    samesite="lax",
                )

    def clear(self, response: Response) -> None:
        """Clear the credential and presence cookies using matching attributes."""
        for name, http_only in (
            (self.options.cookie_name("token"), True),
            (self.options.cookie_name("sessionId"), True),
            ("mol_auth", False),
        ):
            response.delete_cookie(
                name,
                path="/",
                secure=self.options.secure,
                httponly=http_only,
                samesite="lax",
            )
