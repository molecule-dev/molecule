"""User and session routes for password-based Molecule projects."""

import json
import logging
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.oauth import OAuth
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.device_service import DeviceService
from molecule_api.resources.password_reset import (
    ForgotPassword,
    ResetPassword,
    UserPasswordReset,
    hash_account_password,
    valid_reset_token,
    validate_password,
)
from molecule_api.resources.two_factor import TwoFactorAction, UserTwoFactor
from molecule_api.resources.user_oauth import UserOAuth
from molecule_api.resources.user_payments import UserPayments
from molecule_api.security import PasswordProvider
from molecule_api.session import Session, Sessions, unauthorized
from molecule_api.validation import is_email

USERNAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
_LOGGER = logging.getLogger(__name__)
_PUBLIC_COLUMNS = (
    "id",
    "createdAt",
    "updatedAt",
    "username",
    "name",
    "email",
    "emailVerified",
    "avatar",
    "bio",
    "twoFactorEnabled",
    "oauthServer",
    "planKey",
    "planExpiresAt",
    "planAutoRenews",
)


def _error(status: int, code: str, message: str) -> ApiError:
    return ApiError(status, f"user.error.{code}", message)


def _normalize_email(value: str | None) -> str | None:
    normalized = value.strip().lower()[:1023] if value else ""
    if normalized and not is_email(normalized):
        raise _error(400, "emailInvalid", "Invalid email address.")
    return normalized or None


def _public_user(row: Row) -> Row:
    user = {key: row.get(key) for key in _PUBLIC_COLUMNS}
    for key in ("emailVerified", "twoFactorEnabled", "planAutoRenews"):
        user[key] = bool(user[key])
    return user


def _unique_error(error: Exception, fields: Row) -> ApiError | None:
    if (
        getattr(error, "sqlstate", None) != "23505"
        and getattr(error, "sqlite_errorname", None) != "SQLITE_CONSTRAINT_UNIQUE"
    ):
        return None
    # Inspect the driver diagnostics in memory. Only the public error key leaves this function.
    is_username = "username" in (getattr(error, "constraint_name", None) or str(error))
    if is_username and "username" in fields:
        return _error(403, "usernameUnavailable", "Username is unavailable.")
    if "email" in fields:
        return _error(403, "emailAlreadyRegistered", "Email is already registered.")
    return None


class _Profile(BaseModel):
    username: str | None = None
    name: str | None = None
    email: str | None = None

    def fields(self) -> Row:
        fields = self.model_dump(
            include={"username", "name", "email"}, exclude_unset=True
        )
        if "username" in fields:
            name = (fields["username"] or "").strip()[:255]
            if name and not USERNAME_RE.fullmatch(name):
                raise _error(
                    400,
                    "usernameInvalid",
                    "Username may use only letters, numbers, dots, hyphens and underscores.",
                )
            fields["username"] = name
        if fields.get("name") is not None:
            fields["name"] = fields["name"][:255]
        if "email" in fields:
            fields["email"] = _normalize_email(fields["email"])
        return fields


class SignUp(_Profile):
    """Flat signup request fields from the user resource."""

    password: str | None = None
    deviceName: str = Field(default="Unknown", max_length=255)


class LogIn(BaseModel):
    """Flat login request fields from the user resource."""

    username: str | None = None
    email: str | None = None
    password: str | None = None
    passwordResetToken: str | None = None
    twoFactorToken: str | None = None
    deviceName: str = Field(default="Unknown", max_length=255)


class ProfileUpdate(_Profile):
    """Client-writable profile fields and email re-authentication."""

    avatar: str | None = Field(default=None, max_length=256 * 1024)
    bio: str | None = Field(default=None, max_length=1000)
    currentPassword: str | None = None


class PasswordUpdate(BaseModel):
    """Current and replacement passwords."""

    currentPassword: str | None = None
    newPassword: str | None = None


async def _check_credential_envelope(request: Request, route: str) -> None:
    try:
        raw = await request.json()
    except (ValueError, RecursionError):
        return
    if not isinstance(raw, dict):
        return
    if route == "signup":
        nested = raw.get("user")
        if (
            not raw.get("password")
            and isinstance(nested, dict)
            and "password" in nested
        ):
            raise _error(
                400,
                "bodyNestedUnderUser",
                'This body nests its fields under "user"; send username, email and password at the top level.',
            )
        return
    if {"username", "email", "password", "passwordResetToken"} & raw.keys():
        return
    for key, value in raw.items():
        if (
            isinstance(value, dict)
            and any(
                isinstance(value.get(field), str) for field in ("username", "email")
            )
            and any(
                isinstance(value.get(field), str)
                for field in ("password", "passwordResetToken")
            )
        ):
            envelope = json.dumps(key, ensure_ascii=False)
            raise _error(
                400,
                "credentialsNested",
                f"This login endpoint reads credentials at the top level, but this body nests them under {envelope}. "
                "Set loginEndpoint to the route that unwraps this envelope, or use createRequestHandler "
                f"with mapRequest to unwrap req.body[{envelope}] before handlers.logIn.",
            )


class _UserRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        endpoint = super().get_route_handler()

        async def handle(request: Request) -> Response:
            try:
                if self.name in {"signup", "login"}:
                    await _check_credential_envelope(request, self.name)
                response = await endpoint(request)
            except ApiError as error:
                if headers := getattr(request.state, "auth_limit_headers", None):
                    error.headers = {**headers, **(error.headers or {})}
                raise
            if headers := getattr(request.state, "auth_limit_headers", None):
                response.headers.update(headers)
            return response

        return handle


class UserRoutes:
    """Bind User resource handlers to a store and credential providers."""

    def __init__(
        self,
        store: DataStore,
        sessions: Sessions,
        passwords: PasswordProvider,
        two_factor: UserTwoFactor | None = None,
        password_reset: UserPasswordReset | None = None,
        rate_limit: RateLimitProvider | None = None,
        *,
        oauth: OAuth | None = None,
        oauth_origin: str = "",
        payment_bonds: BondRegistry | None = None,
        device_service: DeviceService | None = None,
    ) -> None:
        self.store = store
        self.sessions = sessions
        self.passwords = passwords
        self.two_factor = two_factor
        self.password_reset = password_reset
        self.rate_limit = rate_limit if rate_limit is not None else MemoryRateLimit()
        self.device_service = device_service or DeviceService(store, BondRegistry())
        self.oauth = (
            UserOAuth(store, sessions, oauth, self._sign_in, self._limit, oauth_origin)
            if oauth is not None
            else None
        )
        self.billing = (
            UserPayments(
                store, payment_bonds, self._self, _public_user, self.rate_limit
            )
            if payment_bonds is not None
            else None
        )

    async def _limit(
        self,
        request: Request,
        *identities: str | None,
        scope: str = "auth",
        maximum: int = 10,
    ) -> None:
        address = request.client.host if request.client else "unknown"
        accounts = dict.fromkeys(
            identity.strip().lower()
            for identity in identities
            if identity and identity.strip()
        )
        buckets = [
            (f"auth:{scope}:ip:{address}", 60),
            *((f"auth:{scope}:acct:{identity}", maximum) for identity in accounts),
        ]
        try:
            limits = [
                await self.rate_limit.consume(key, window_ms=900_000, maximum=budget)
                for key, budget in buckets
            ]
        except Exception as error:  # noqa: BLE001 - preserve the underlying credential checks on limiter failure
            _LOGGER.warning(
                "Auth rate-limit provider failed (%s).", type(error).__name__
            )
            return
        tightest = min(limits, key=lambda result: result.remaining)
        headers = {
            "RateLimit-Limit": str(tightest.total),
            "RateLimit-Remaining": str(tightest.remaining),
            "RateLimit-Reset": str(tightest.reset_epoch_seconds),
        }
        request.state.auth_limit_headers = headers
        blocked = [limit for limit in limits if not limit.allowed]
        if blocked:
            retry = max(
                limit.retry_after if limit.retry_after is not None else 1
                for limit in blocked
            )
            raise ApiError(
                429,
                "user.error.tooManyRequests",
                "Too many attempts. Please wait and try again.",
                headers={**headers, "Retry-After": str(retry)},
            )

    def router(self) -> APIRouter:
        """Mount the current user, signup, login, logout, and account mutation routes."""
        router = APIRouter(route_class=_UserRoute)
        router.add_api_route("/users", self.signup, methods=["POST"], status_code=201)
        router.add_api_route("/users/log-in", self.login, methods=["POST"])
        if self.oauth is not None:
            router.add_api_route(
                "/users/oauth/{provider}", self.oauth.authorize, methods=["GET"]
            )
            router.add_api_route(
                "/users/log-in/oauth", self.oauth.login, methods=["POST"]
            )
        if self.billing is not None:
            self.billing.add_routes(router)
        router.add_api_route("/users/logout", self.logout, methods=["POST"])
        if self.password_reset is not None:
            router.add_api_route(
                "/users/forgot-password", self.forgot_password, methods=["POST"]
            )
            router.add_api_route(
                "/users/reset-password", self.reset_password, methods=["POST"]
            )
        router.add_api_route("/users/me", self.current, methods=["GET"])
        router.add_api_route("/users/{id}", self.read, methods=["GET"])
        router.add_api_route("/users/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/users/{id}", self.delete, methods=["DELETE"])
        router.add_api_route(
            "/users/{id}/password", self.change_password, methods=["PATCH"]
        )
        router.add_api_route(
            "/users/{id}/password",
            self.change_password,
            methods=["POST"],
            include_in_schema=False,
        )
        if self.two_factor is not None:
            router.add_api_route(
                "/users/{id}/verify-two-factor",
                self.verify_two_factor,
                methods=["POST"],
            )
        return router

    async def _sign_in(self, user: Row, device_name: str, status: int) -> Response:
        device_id, created = await self.device_service.register_in_transaction(
            user["id"], device_name or "Unknown"
        )
        claims = self.sessions.claims(user["id"], device_id)
        token = self.sessions.issue(claims)
        props = _public_user(user)
        response = json_response(
            {"props": props, "user": props, "accessToken": token}, status
        )
        self.sessions.write(response, token, claims["id"])
        if created:
            response.background = BackgroundTask(
                self.device_service.track_registration, user["id"], device_id
            )
        return response

    async def signup(self, body: SignUp, request: Request) -> Response:
        """Create the user, password, and session in one transaction."""
        await self._limit(request, body.username, body.email)
        digest = await hash_account_password(
            self.passwords, validate_password(body.password)
        )
        fields = {"id": str(uuid4()), **body.fields()}
        try:
            async with self.store.transaction():
                user = await self.store.create("users", fields)
                await self.store.create(
                    "usersSecrets", {"id": user["id"], "passwordHash": digest}
                )
                return await self._sign_in(user, body.deviceName, 201)
        except Exception as error:
            duplicate = _unique_error(error, fields)
            if duplicate is not None:
                raise duplicate from None
            raise

    async def login(self, body: LogIn, request: Request) -> Response:
        """Validate the password before issuing a new device credential."""
        await self._limit(request, body.username, body.email)
        user = None
        if body.username:
            user = await self.store.find_one("users", username=body.username)
        elif body.email:
            user = await self.store.find_one("users", email=body.email.strip().lower())
        private = (
            await self.store.find_one("usersSecrets", id=user["id"]) if user else None
        )
        valid = await self.passwords.verify(
            (body.password or "")[:1024],
            private.get("passwordHash") if private else None,
        )
        valid = bool(valid and body.password and len(body.password) <= 1024)
        recovered = bool(
            not valid
            and private
            and body.passwordResetToken
            and valid_reset_token(private, body.passwordResetToken)
        )
        if not user or not (valid or recovered):
            raise _error(403, "invalidCredentials", "Invalid credentials.")
        async with self.store.transaction():
            current = await self.store.find_one_for_update("users", id=user["id"])
            current_private = await self.store.find_one("usersSecrets", id=user["id"])
            valid = bool(
                valid
                and private
                and current_private
                and private["passwordHash"] == current_private["passwordHash"]
            )
            recovered = bool(
                recovered
                and current_private
                and body.passwordResetToken
                and valid_reset_token(current_private, body.passwordResetToken)
            )
            if current is None or not (valid or recovered):
                raise _error(403, "invalidCredentials", "Invalid credentials.")
            user, private = current, current_private
            if user["twoFactorEnabled"]:
                if not private or not private["twoFactorSecret"]:
                    raise _error(
                        500,
                        "twoFactorVerificationUnavailable",
                        "Two-factor verification unavailable.",
                    )
                if not body.twoFactorToken:
                    return json_response({"twoFactorRequired": True}, 206)
                if self.two_factor is None:
                    raise _error(
                        500,
                        "twoFactorVerificationUnavailable",
                        "Two-factor verification unavailable.",
                    )
                await self.two_factor.consume(private, body.twoFactorToken, login=True)
            if recovered and private:
                consumed = await self.store.update(
                    "usersSecrets",
                    {"passwordResetToken": None, "passwordResetTokenAt": None},
                    id=user["id"],
                    passwordResetToken=private["passwordResetToken"],
                )
                if consumed is None:
                    raise _error(403, "invalidCredentials", "Invalid credentials.")
            return await self._sign_in(user, body.deviceName, 200)

    async def forgot_password(self, request: Request, body: ForgotPassword) -> Response:
        """Send the account's recovery credential through the active email bond."""
        await self._limit(request, body.email)
        if self.password_reset is None:
            raise _error(
                501, "passwordResetUnavailable", "Password reset is not available."
            )
        await self.password_reset.forgot(body.email)
        return json_response({"success": True})

    async def reset_password(self, request: Request, body: ResetPassword) -> Response:
        """Consume the recovery credential and rotate the password."""
        await self._limit(request)
        if self.password_reset is None:
            raise _error(
                501, "passwordResetUnavailable", "Password reset is not available."
            )
        await self.password_reset.reset(body.token, body.password)
        return json_response({"success": True})

    async def verify_two_factor(
        self, request: Request, id: str, body: TwoFactorAction
    ) -> Response:
        """Run the enrollment action for the authenticated account."""
        session = await self._self(request, id)
        await self._limit(request, session.user_id, scope="2fa", maximum=5)
        if self.two_factor is None:
            raise _error(
                500,
                "twoFactorNotAvailable",
                "Two-factor authentication is not available.",
            )
        return json_response(await self.two_factor.change(session.user_id, body))

    async def current(self, request: Request) -> Response:
        """Restore a client session through a bearer header or browser cookie."""
        session = await self.sessions.authenticate(request)
        user = await self.store.find_one("users", id=session.user_id)
        if user is None:
            raise unauthorized()
        props = _public_user(user)
        body: dict[str, object] = {"user": props, "props": props}
        if session.header_token:
            body["accessToken"] = session.header_token
        body["twoFactorEnabled"] = props["twoFactorEnabled"]
        secrets = await self.store.find_one("usersSecrets", id=session.user_id)
        body["hasPendingTwoFactor"] = bool(
            secrets and secrets["pendingTwoFactorSecret"]
        )
        return json_response(body)

    async def _self(self, request: Request, id: str) -> Session:
        session = await self.sessions.authenticate(request)
        if id not in ("me", session.user_id):
            raise unauthorized()
        return session

    async def read(self, request: Request, id: str) -> Response:
        """Read the authenticated user's resource."""
        session = await self._self(request, id)
        user = await self.store.find_one("users", id=session.user_id)
        if user is None:
            raise _error(404, "notFound", "User not found.")
        return json_response({"props": _public_user(user)})

    async def _require_password(self, user_id: str, supplied: str | None) -> Row | None:
        private = await self.store.find_one("usersSecrets", id=user_id)
        if private and private.get("passwordHash"):
            if not supplied:
                raise _error(
                    400, "currentPasswordRequired", "Current password is required."
                )
            if len(supplied) > 1024 or not await self.passwords.verify(
                supplied, private["passwordHash"]
            ):
                raise _error(
                    403, "currentPasswordIncorrect", "Current password is incorrect."
                )
        return private

    async def update(self, request: Request, id: str, body: ProfileUpdate) -> Response:
        """Update profile fields, requiring the current password for changed email."""
        session = await self._self(request, id)
        fields = {
            **body.fields(),
            **body.model_dump(include={"avatar", "bio"}, exclude_unset=True),
        }
        if "email" in fields:
            await self._limit(request, session.user_id, scope="credential-change")
            current = await self.store.find_one("users", id=session.user_id)
            if current is None:
                raise unauthorized()
            if current["email"] != fields["email"]:
                await self._require_password(session.user_id, body.currentPassword)
                fields["emailVerified"] = False
        try:
            user = await self.store.update(
                "users", {**fields, "updatedAt": datetime.now(UTC)}, id=session.user_id
            )
        except Exception as error:
            duplicate = _unique_error(error, fields)
            if duplicate is not None:
                raise duplicate from None
            raise
        if user is None:
            raise _error(404, "notFound", "User not found.")
        return json_response({"props": _public_user(user)})

    async def change_password(
        self, request: Request, id: str, body: PasswordUpdate
    ) -> Response:
        """Change the password and revoke all other devices atomically."""
        session = await self._self(request, id)
        await self._limit(request, session.user_id, scope="credential-change")
        password = validate_password(body.newPassword, changing=True)
        private = await self._require_password(session.user_id, body.currentPassword)
        digest = await hash_account_password(self.passwords, password)
        async with self.store.transaction():
            if private:
                updated = await self.store.update(
                    "usersSecrets",
                    {
                        "passwordHash": digest,
                        "passwordResetToken": None,
                        "passwordResetTokenAt": None,
                    },
                    id=session.user_id,
                    passwordHash=private["passwordHash"],
                )
                if updated is None:
                    raise _error(
                        403,
                        "currentPasswordIncorrect",
                        "Current password is incorrect.",
                    )
            else:
                await self.store.create(
                    "usersSecrets", {"id": session.user_id, "passwordHash": digest}
                )
            # Use explicit exclusion so other sessions are revoked in one statement.
            await self.store.delete_others(
                "devices", "id", session.device_id, userId=session.user_id
            )
        self.device_service.notify_revoked(None)
        return json_response({"success": True})

    async def logout(self, request: Request) -> Response:
        """Revoke the current device before clearing cookies."""
        session = await self.sessions.authenticate(request)
        await self.device_service.revoke_owned(session.device_id, session.user_id)
        response = json_response({"success": True})
        self.sessions.clear(response)
        return response

    async def delete(self, request: Request, id: str) -> Response:
        """Remove a user's password, devices and profile together."""
        session = await self._self(request, id)
        async with self.store.transaction():
            await self.store.delete("usersSecrets", id=session.user_id)
            await self.store.delete("devices", userId=session.user_id)
            await self.store.delete("users", id=session.user_id)
        self.device_service.notify_revoked(None)
        response = json_response({"props": {"id": session.user_id}})
        self.sessions.clear(response)
        return response
