"""Single-use password recovery for the User resource."""

import hmac
import logging
from datetime import UTC, datetime
from hashlib import sha256
from html import escape
from secrets import token_hex
from urllib.parse import urlencode, urlsplit

from pydantic import BaseModel

from molecule_api.database import DataStore, Row
from molecule_api.emails import EmailMessage, EmailTransport
from molecule_api.http import ApiError
from molecule_api.locales import translations
from molecule_api.resources.device_service import DeviceService
from molecule_api.security import PasswordProvider, PasswordTooLong

logger = logging.getLogger(__name__)


class ForgotPassword(BaseModel):
    """Request recovery for an email address."""

    email: str | None = None


class ResetPassword(BaseModel):
    """Confirm recovery with a token and a replacement password."""

    token: str | None = None
    password: str | None = None


def user_error(status: int, code: str, message: str) -> ApiError:
    """Create a standard User resource error."""
    return ApiError(status, f"user.error.{code}", message)


def validate_password(value: str | None, *, changing: bool = False) -> str:
    """Apply the User package's common password-length contract."""
    if not value:
        name = "newPasswordRequired" if changing else "passwordRequired"
        raise user_error(
            400,
            name,
            "New password is required." if changing else "Password is required.",
        )
    if len(value) < 8:
        raise user_error(
            400, "passwordTooShort", "Password must be at least 8 characters."
        )
    if len(value) > 1024:
        raise user_error(
            400, "passwordTooLong", "Password must be at most 1024 characters."
        )
    return value


async def hash_account_password(provider: PasswordProvider, password: str) -> str:
    try:
        return await provider.hash(password)
    except PasswordTooLong:
        raise user_error(
            400, "passwordTooLong", "The password exceeds the provider's length limit."
        ) from None


def hash_reset_token(value: str) -> str:
    """Hash the recovery credential for storage."""
    return sha256(value.encode()).hexdigest()


def valid_reset_token(private: Row, token: str) -> bool:
    """Check the token digest and reject expired or future issuance times."""
    digest, created = (
        private.get("passwordResetToken"),
        private.get("passwordResetTokenAt"),
    )
    if not digest or not created or len(token) != 64:
        return False
    if not hmac.compare_digest(digest, hash_reset_token(token)):
        return False
    try:
        timestamp = (
            datetime.fromisoformat(created) if isinstance(created, str) else created
        )
        age = (datetime.now(UTC) - timestamp).total_seconds()
    except (ValueError, TypeError):
        return False
    return 0 <= age <= 3600


class UserPasswordReset:
    """Deliver a recovery link and consume it in the password-update transaction."""

    def __init__(
        self,
        store: DataStore,
        passwords: PasswordProvider,
        transport: EmailTransport | None,
        *,
        name: str = "App",
        origin: str = "",
        sender: str | None = None,
        device_service: DeviceService | None = None,
    ) -> None:
        self.store = store
        self.passwords = passwords
        self.transport = transport
        self.name = name
        self.origin = origin.rstrip("/")
        self.sender = sender or f"no-reply@{urlsplit(origin).hostname or 'localhost'}"
        self.device_service = device_service

    def _email(self, recipient: str, token: str) -> EmailMessage:
        messages = translations("@molecule/api-locales-user", "en")
        prefix = "user.email.passwordReset"
        link = (
            f"{self.origin}/reset-password?"
            + urlencode({"token": token, "email": recipient})
            if self.origin
            else ""
        )
        text = messages[prefix + "Text"].replace("{{token}}", token)
        html = messages[prefix + "Html"].replace("{{token}}", token)
        if link:
            text += "\n\n" + messages[prefix + "Link"].replace("{{url}}", link)
            html += messages[prefix + "HtmlLink"].replace(
                "{{url}}", escape(link, quote=True)
            )
        return EmailMessage(
            self.sender,
            recipient,
            messages[prefix + "Subject"].replace("{{appName}}", self.name),
            text=text,
            html=html,
            subject_key=prefix + "Subject",
            text_key=prefix + "Text",
            html_key=prefix + "Html",
        )

    async def forgot(self, email: str | None) -> None:
        """Send an email for a known account, with the same success response for unknown addresses."""
        if not email:
            raise user_error(400, "emailRequired", "Email is required.")
        if self.transport is None:
            raise user_error(
                501, "passwordResetUnavailable", "Password reset is not available."
            )
        user = await self.store.find_one("users", email=email.strip().lower())
        if user is None:
            return
        token = token_hex(32)
        updated = await self.store.update(
            "usersSecrets",
            {
                "passwordResetToken": hash_reset_token(token),
                "passwordResetTokenAt": datetime.now(UTC),
            },
            id=user["id"],
        )
        if updated is not None:
            try:
                await self.transport.send_mail(self._email(user["email"], token))
            except Exception as error:  # noqa: BLE001 - sender failure must not reveal that the account exists
                logger.warning(
                    "Password recovery transport failed (%s)", type(error).__name__
                )

    async def reset(self, token: str | None, password: str | None) -> None:
        """Consume a reset credential atomically and revoke existing devices."""
        if not token:
            raise user_error(400, "tokenRequired", "Token is required.")
        password = validate_password(password, changing=True)
        private = (
            await self.store.find_one(
                "usersSecrets", passwordResetToken=hash_reset_token(token)
            )
            if len(token) == 64
            else None
        )
        if private is None or not valid_reset_token(private, token):
            raise user_error(401, "invalidToken", "Invalid token.")
        digest = await hash_account_password(self.passwords, password)
        async with self.store.transaction():
            updated = await self.store.update(
                "usersSecrets",
                {
                    "passwordHash": digest,
                    "passwordResetToken": None,
                    "passwordResetTokenAt": None,
                },
                id=private["id"],
                passwordResetToken=private["passwordResetToken"],
            )
            if updated is None:
                raise user_error(401, "invalidToken", "Invalid token.")
            await self.store.delete("devices", userId=private["id"])
        if self.device_service is not None:
            self.device_service.notify_revoked(None)
