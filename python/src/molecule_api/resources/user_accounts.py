"""Trusted composition helpers backed by the standard user and device routes."""

import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from typing import Literal, TypedDict

from fastapi import Request, Response
from pydantic import ValidationError
from starlette.background import BackgroundTasks

from molecule_api.database import Row
from molecule_api.http import ApiError
from molecule_api.resources.users import LogIn, SignUp, UserRoutes

type FailureReason = Literal[
    "username-invalid",
    "username-taken",
    "email-invalid",
    "email-taken",
    "password-required",
    "password-too-short",
    "password-too-long",
    "invalid-credentials",
    "two-factor-required",
    "two-factor-invalid",
    "invalid",
    "unavailable",
]
type FailureField = Literal["username", "email", "password", "twoFactorToken"]


class AccountSession(TypedDict):
    ok: Literal[True]
    user: Row
    token: str


class AccountFailure(TypedDict):
    ok: Literal[False]
    reason: FailureReason
    field: FailureField | None
    message: str
    statusCode: int
    errorKey: str


type AccountResult = AccountSession | AccountFailure

_FAILURES: dict[str, tuple[FailureReason, FailureField | None]] = {
    "user.error.usernameInvalid": ("username-invalid", "username"),
    "user.error.usernameUnavailable": ("username-taken", "username"),
    "user.error.emailInvalid": ("email-invalid", "email"),
    "user.error.emailAlreadyRegistered": ("email-taken", "email"),
    "user.error.passwordRequired": ("password-required", "password"),
    "user.error.passwordTooShort": ("password-too-short", "password"),
    "user.error.passwordTooLong": ("password-too-long", "password"),
    "user.error.invalidCredentials": ("invalid-credentials", None),
    "user.error.invalidTwoFactorToken": ("two-factor-invalid", "twoFactorToken"),
}
_LOGGER = logging.getLogger(__name__)


def _failure(status: int, key: str, message: str) -> AccountFailure:
    reason, field = _FAILURES.get(
        key, ("unavailable" if status >= 500 else "invalid", None)
    )
    return {
        "ok": False,
        "reason": reason,
        "field": field,
        "message": message,
        "statusCode": status,
        "errorKey": key,
    }


class UserAccounts:
    """Support custom request envelopes without alternate credential or session code."""

    def __init__(self, routes: UserRoutes) -> None:
        self.routes = routes

    async def create_account(
        self, values: Mapping[str, object], request: Request, response: Response
    ) -> AccountResult:
        """Create and sign in an account using the standard signup policy."""
        try:
            body = SignUp.model_validate(
                {key: values[key] for key in SignUp.model_fields if key in values}
            )
        except ValidationError:
            return _failure(400, "", "Invalid account details.")
        return await self._result(lambda: self.routes.signup(body, request), response)

    async def sign_in(
        self, values: Mapping[str, object], request: Request, response: Response
    ) -> AccountResult:
        """Check the password and second factor before issuing a device-bound session."""
        try:
            body = LogIn.model_validate(
                {
                    key: values[key]
                    for key in LogIn.model_fields
                    if key in values and key != "passwordResetToken"
                }
            )
        except ValidationError:
            return _failure(400, "", "Invalid credentials.")
        return await self._result(lambda: self.routes.login(body, request), response)

    async def _result(
        self, run: Callable[[], Awaitable[Response]], target: Response
    ) -> AccountResult:
        try:
            received = await run()
        except ApiError as error:
            return _failure(error.status, error.key, str(error))
        except Exception:  # noqa: BLE001 - a custom envelope receives a sanitized backend failure
            return _failure(500, "", "")
        body = json.loads(received.body)
        if received.status_code == 206 or body.get("twoFactorRequired") is True:
            return {
                "ok": False,
                "reason": "two-factor-required",
                "field": "twoFactorToken",
                "message": "A two-factor code is required.",
                "statusCode": 206,
                "errorKey": "user.twoFactorRequired",
            }
        for header, value in received.raw_headers:
            if header in {b"authorization", b"set-cookie"}:
                target.raw_headers.append((header, value))
        if received.background is not None:
            tasks = [
                task
                for task in (target.background, received.background)
                if task is not None
            ]
            target.background = BackgroundTasks(tasks)
        return {"ok": True, "user": body["props"], "token": body["accessToken"]}

    async def check_password(self, user_id: str, password: str) -> bool:
        """Run the bonded password comparison, including for a missing credential."""
        if not isinstance(password, str) or not password:
            return False
        digest = None
        try:
            stored = await self.routes.store.find_by_id("usersSecrets", user_id)
            if stored is not None and isinstance(stored.get("passwordHash"), str):
                digest = stored["passwordHash"]
        except Exception as error:  # noqa: BLE001 - still perform the missing-credential comparison
            _LOGGER.warning(
                "Account credential lookup failed (%s)", type(error).__name__
            )
        matches = await self.routes.passwords.verify(password, digest)
        return digest is not None and matches

    async def issue_session(
        self, user_id: str, response: Response, *, device_name: str = "Unknown"
    ) -> str:
        """Issue a device-bound session for an account the application authenticated."""
        device_id = await self.routes.device_service.create_or_update(
            user_id, device_name or "Unknown"
        )
        if not device_id:
            raise RuntimeError("The session device could not be created")
        sessions = self.routes.sessions
        claims = sessions.claims(user_id, device_id)
        token = sessions.issue(claims)
        if not token:
            raise RuntimeError("The bonded JWT provider signed no token")
        sessions.write(response, token, claims["id"])
        return token
