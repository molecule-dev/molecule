"""OAuth initiation, verified account linking, and device-backed sign-in."""

import hmac
import logging
import re
from base64 import urlsafe_b64encode
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from hashlib import sha256
from secrets import token_hex, token_urlsafe
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from fastapi import Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field

from molecule_api.bonds.structured_logging import safe_value
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.oauth import (
    OAuth,
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthProfile,
)
from molecule_api.session import Sessions
from molecule_api.validation import is_email

_logger = logging.getLogger(__name__)
_COOKIES = ("oauth_state", "oauth_verifier", "oauth_context")
_FLOW_TTL = 300
_USERNAME = re.compile(r"[^A-Za-z0-9._@-]+")


class OAuthLogin(BaseModel):
    server: str | None = Field(default=None, max_length=100)
    code: str | None = Field(default=None, max_length=8192)
    state: str | None = Field(default=None, max_length=512)
    deviceName: str = Field(default="Unknown", max_length=255)


def _error(status: int, code: str, message: str) -> ApiError:
    return ApiError(status, f"user.error.{code}", message)


def _challenge(value: str) -> str:
    return urlsafe_b64encode(sha256(value.encode()).digest()).decode().rstrip("=")


def _redirect_path(value: str) -> str:
    decoded = unquote(value)
    if (
        not decoded.startswith("/")
        or decoded.startswith("//")
        or "\\" in decoded
        or any(ord(char) < 32 or ord(char) == 127 for char in decoded)
    ):
        return ""
    if not value.startswith("/") or len(value) > 1024:
        return ""
    return value


def _normalize_email(value: object) -> str | None:
    if isinstance(value, str):
        email = value.strip().lower()[:1023]
        if email and is_email(email):
            return email
    return None


class UserOAuth:
    def __init__(
        self,
        store: DataStore,
        sessions: Sessions,
        oauth: OAuth,
        sign_in: Callable[[Row, str, int], Awaitable[Response]],
        limit: Callable[[Request], Awaitable[None]],
        origin: str = "",
    ) -> None:
        self.store = store
        self.sessions = sessions
        self.oauth = oauth
        self._sign_in = sign_in
        self._limit = limit
        self._origin = origin.strip().rstrip("/")
        if self._origin:
            parsed = urlsplit(self._origin)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or parsed.path
                or parsed.query
                or parsed.fragment
            ):
                raise ValueError("APP_ORIGIN must be an absolute web origin for OAuth.")

    def _set_cookie(self, response: Response, name: str, value: str, age: int) -> None:
        response.set_cookie(
            self.sessions.options.cookie_name(name),
            value,
            max_age=age,
            path="/",
            secure=self.sessions.options.secure,
            httponly=True,
            samesite="lax",
        )

    def _cookie(self, request: Request, name: str) -> str:
        return request.cookies.get(self.sessions.options.cookie_name(name), "")

    async def authorize(
        self, request: Request, provider: str, redirect_to: str = ""
    ) -> Response:
        await self._limit(request)
        oauth_provider = self.oauth.get_provider(provider)
        builder = getattr(oauth_provider, "get_authorize_url", None)
        if not callable(builder):
            raise _error(404, "oauthServerNotConfigured", "OAuth provider unavailable.")
        state = token_hex(32)
        verifier = token_urlsafe(32)
        challenge = _challenge(verifier)
        redirect_uri = (
            self._origin + _redirect_path(redirect_to) if self._origin else None
        )
        try:
            authorize = builder(OAuthAuthorizeParams(state, redirect_uri, challenge))
            if (
                not authorize
                or urlsplit(authorize).scheme not in {"http", "https"}
                or not urlsplit(authorize).hostname
            ):
                raise OAuthConfigurationError(
                    "The provider authorization URL is unavailable."
                )
        except (OAuthConfigurationError, ValueError):
            raise _error(
                503, "oauthServerNotConfigured", "OAuth provider unavailable."
            ) from None
        flow = self.sessions.tokens.sign(
            {
                "purpose": "oauth",
                "state": state,
                "provider": provider,
                "redirectUri": redirect_uri or "",
                "challenge": challenge,
            },
            _FLOW_TTL,
        )
        response = RedirectResponse(
            authorize, status_code=302, headers={"Cache-Control": "no-store"}
        )
        for name, value in zip(_COOKIES, (state, verifier, flow), strict=True):
            self._set_cookie(response, name, value, _FLOW_TTL)
        return response

    def _flow(self, request: Request, body: OAuthLogin) -> tuple[str, str | None]:
        state = self._cookie(request, "oauth_state")
        verifier = self._cookie(request, "oauth_verifier")
        sealed = self._cookie(request, "oauth_context")
        claims = self.sessions.tokens.verify(sealed) if sealed else None
        if (
            not body.state
            or not state
            or not verifier
            or not claims
            or not hmac.compare_digest(state.encode(), body.state.encode())
            or claims.get("purpose") != "oauth"
            or claims.get("state") != state
            or claims.get("provider") != body.server
            or not hmac.compare_digest(
                str(claims.get("challenge", "")), _challenge(verifier)
            )
        ):
            raise _error(403, "oauthStateMismatch", "OAuth state mismatch.")
        redirect_uri = claims.get("redirectUri")
        return verifier, redirect_uri if isinstance(
            redirect_uri, str
        ) and redirect_uri else None

    async def login(self, request: Request, body: OAuthLogin) -> Response:
        try:
            await self._limit(request)
            response = await self._login(request, body)
        except ApiError as error:
            response = error.response()
        except Exception as error:  # noqa: BLE001 - login errors can contain private provider or database diagnostics
            _logger.warning("OAuth sign-in failed (%s).", type(error).__name__)
            response = _error(
                500, "oauthLoginFailed", "OAuth sign-in failed."
            ).response()
        for name in _COOKIES:
            self._set_cookie(response, name, "", 0)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def _login(self, request: Request, body: OAuthLogin) -> Response:
        if not body.server or not body.code:
            raise _error(
                400, "badRequest", "Provide an OAuth provider and authorization code."
            )
        verifier, redirect_uri = self._flow(request, body)
        provider = self.oauth.get_provider(body.server)
        if provider is None:
            raise _error(403, "oauthServerNotConfigured", "OAuth provider unavailable.")
        try:
            profile = await provider.verify(body.code, verifier, redirect_uri)
        except OAuthConfigurationError:
            raise _error(
                503, "oauthServerNotConfigured", "OAuth provider unavailable."
            ) from None
        if profile is None:
            raise _error(403, "oauthVerificationFailed", "OAuth verification failed.")
        if profile["oauthServer"] != body.server or not profile["oauthId"]:
            raise _error(
                500, "oauthLoginFailed", "OAuth provider returned an invalid identity."
            )
        try:
            return await self._sign_in_profile(profile, body.deviceName)
        except Exception as error:
            if (
                getattr(error, "sqlstate", None) != "23505"
                and getattr(error, "sqlite_errorname", None)
                != "SQLITE_CONSTRAINT_UNIQUE"
            ):
                raise
            # A password signup may win the email or username race outside the OAuth lock.
            return await self._sign_in_profile(profile, body.deviceName)

    async def _sign_in_profile(
        self, profile: OAuthProfile, device_name: str
    ) -> Response:
        email = _normalize_email(profile.get("email"))
        verified = bool(email) and profile.get("emailVerified") is True
        provider_key = f"oauth:{profile['oauthServer']}:{profile['oauthId']}"
        async with self.store.transaction():
            await self.store.lock_key(provider_key)
            if email:
                await self.store.lock_key(f"oauth-email:{email}")
            identity = {
                "oauthServer": profile["oauthServer"],
                "oauthId": profile["oauthId"],
            }
            account = await self.store.find_one_for_update("users", **identity)
            if account is not None and account["twoFactorEnabled"]:
                return json_response(
                    {
                        "error": "Two-factor authentication is enabled. Continue with password sign-in.",
                        "errorKey": "user.error.twoFactorRequiresPassword",
                        "twoFactorRequired": True,
                    },
                    403,
                )
            now = datetime.now(UTC)
            metadata = safe_value(profile["oauthData"])
            base: Row = {**identity, "oauthData": metadata, "updatedAt": now}
            if account is not None:
                account = await self._update_existing(
                    account, profile, email, verified, base
                )
            elif email and (
                claimed := await self.store.find_one_for_update("users", email=email)
            ):
                if not verified or claimed["emailVerified"]:
                    raise _error(
                        409,
                        "oauthEmailCollision",
                        "This email is already registered. Sign in with the existing method.",
                    )
                account = await self._claim(claimed, base, now)
            else:
                account = await self._create(profile, email, verified, base)
            return await self._sign_in(account, device_name, 200)

    async def _update_existing(
        self,
        account: Row,
        profile: OAuthProfile,
        email: str | None,
        verified: bool,
        base: Row,
    ) -> Row:
        display_name = profile.get("name") or (
            email.split("@", 1)[0] if email else None
        )
        if display_name and not account.get("name"):
            base["name"] = display_name[:255]
        if not account.get("bio") and (bio := profile.get("bio")):
            base["bio"] = bio[:1000]
        if verified and email:
            if account.get("email") == email:
                base["emailVerified"] = True
            elif not account.get("email") and not await self.store.find_one(
                "users", email=email
            ):
                base.update(email=email, emailVerified=True)
        updated = await self.store.update("users", base, id=account["id"])
        if updated is None:
            raise _error(
                409,
                "oauthLoginFailed",
                "The linked account changed. Try signing in again.",
            )
        return updated

    async def _claim(self, account: Row, base: Row, now: datetime) -> Row:
        user_id = account["id"]
        updated = await self.store.update(
            "users",
            {**base, "emailVerified": True, "twoFactorEnabled": False},
            id=user_id,
        )
        if updated is None:
            raise _error(
                409, "oauthEmailCollision", "The account changed. Try signing in again."
            )
        await self.store.update(
            "usersSecrets",
            {
                "passwordHash": None,
                "passwordResetToken": None,
                "passwordResetTokenAt": None,
                "pendingTwoFactorSecret": None,
                "twoFactorSecret": None,
                "lastTwoFactorTimeStep": None,
            },
            id=user_id,
        )
        if self.oauth.bonds.is_bonded("api-key"):
            await self.store.update(
                "api_keys", {"revoked_at": now}, user_id=user_id, revoked_at=None
            )
        if self.oauth.bonds.is_bonded("device-auth-token"):
            devices = await self.store.find_many("devices", userId=user_id, limit=None)
            for device in devices:
                await self.store.update(
                    "device_auth_tokens",
                    {"revoked_at": now},
                    device_id=device["id"],
                    revoked_at=None,
                )
        await self.store.delete("devices", userId=user_id)
        return updated

    async def _create(
        self, profile: OAuthProfile, email: str | None, verified: bool, base: Row
    ) -> Row:
        candidate = _USERNAME.sub("-", profile.get("username", ""))[:240].strip("-")
        default = f"{profile['oauthServer']}-{token_hex(8)}"
        initial = candidate or default
        username = initial
        for index in range(2, 7):
            if await self.store.find_one("users", username=username) is None:
                break
            username = f"{initial}-{index}"
        else:
            username = default
        user_id = str(uuid4())
        name = profile.get("name") or (email.split("@", 1)[0] if email else None)
        row = await self.store.create(
            "users",
            {
                **base,
                "id": user_id,
                "username": username,
                "name": name[:255] if name else None,
                "email": email,
                "emailVerified": verified,
                "bio": profile.get("bio", "")[:1000] or None,
            },
        )
        await self.store.create("usersSecrets", {"id": user_id})
        return row
