"""Provision server-managed users without issuing a session or touching an existing password."""

from collections.abc import Mapping, Sequence
from contextlib import AsyncExitStack
from datetime import UTC, datetime
from typing import Literal, NotRequired, TypedDict, cast
from uuid import uuid4

from pydantic import ConfigDict, Field, ValidationError, create_model, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.js_values import js_string
from molecule_api.resource import BaseProps, Resource
from molecule_api.resources.password_reset import hash_account_password
from molecule_api.resources.users import USERNAME_RE
from molecule_api.security import PasswordProvider
from molecule_api.validation import is_email, validate_utf16_limit

_MISSING = object()
_SENSITIVE = frozenset(
    {
        "oauthData",
        "oauthId",
        "emailConfirmationToken",
        "emailConfirmationTokenAt",
        "passwordResetToken",
        "passwordResetTokenAt",
        "passwordHash",
        "twoFactorSecret",
        "pendingTwoFactorSecret",
        "anonymousSecretHash",
        "anonymousSecret",
        "stripeCustomerId",
    }
)


class UserProps(BaseProps):
    """The default user schema used by trusted account provisioning."""

    model_config = ConfigDict(strict=True)

    username: str | None = None
    name: str | None = None
    email: str | None = None
    emailVerified: bool | None = None
    avatar: str | None = Field(default=None, max_length=256 * 1024)
    bio: str | None = Field(default=None, max_length=1000)
    twoFactorEnabled: bool | None = None
    oauthServer: str | None = None
    oauthId: str | None = None
    oauthData: dict[str, object] | None = None
    planKey: str | None = None
    planExpiresAt: datetime | None = None
    planAutoRenews: bool | None = None

    @field_validator("email")
    @classmethod
    def email_address(cls, value: str | None) -> str | None:
        if value is not None and not is_email(value):
            raise ValueError("Invalid email address")
        return value

    @field_validator("planExpiresAt", mode="before")
    @classmethod
    def utc_expiry(cls, value: object) -> object:
        parsed = cls.timestamp_input(value)
        return datetime.fromisoformat(parsed) if isinstance(parsed, str) else parsed

    @field_validator(
        "username",
        "name",
        "emailVerified",
        "twoFactorEnabled",
        "oauthServer",
        "oauthId",
        "oauthData",
        "planKey",
        "planAutoRenews",
    )
    @classmethod
    def require_optional_value(cls, value: object) -> object:
        if value is None:
            raise ValueError("Expected a non-null value")
        return value

    @field_validator("avatar", "bio")
    @classmethod
    def text_length(cls, value: str | None, info) -> str | None:
        if value is not None:
            validate_utf16_limit(
                value, maximum=1000 if info.field_name == "bio" else 256 * 1024
            )
        return value


def create_user_resource(
    *,
    oauth_servers: Sequence[str] | None = None,
    plan_keys: Sequence[str] | None = None,
) -> Resource:
    """Build a users resource with optional OAuth server and plan key constraints."""
    fields = {
        field: (Literal[*values], None)
        for field, values in (("oauthServer", oauth_servers), ("planKey", plan_keys))
        if values
    }
    schema = (
        create_model("UserProps", __base__=UserProps, **fields) if fields else UserProps
    )
    return Resource("User", "users", schema)


USER_RESOURCE = create_user_resource()

type FailureReason = Literal[
    "identityRequired",
    "invalidUsername",
    "invalidPassword",
    "lookupFailed",
    "conflict",
    "invalidProps",
    "userNotCreated",
    "credentialsFailed",
    "completeTargetMissing",
    "completeIdentityMismatch",
    "completeNotOwned",
]


class ProvisionedUser(TypedDict):
    status: Literal["created", "completed", "existing"]
    id: str
    props: Row
    hasPassword: bool


class ProvisioningFailure(TypedDict):
    status: Literal["failed"]
    reason: FailureReason
    errorKey: str
    error: str
    id: NotRequired[str]


class ProvisioningRecovery(TypedDict):
    id: str
    passwordRequired: bool


class PartialProvisioning(TypedDict):
    status: Literal["partial"]
    reason: Literal["credentialsFailed"]
    errorKey: str
    error: str
    id: str
    recovery: ProvisioningRecovery


type ProvisionResult = ProvisionedUser | ProvisioningFailure | PartialProvisioning


def strip_sensitive_user_columns(row: Mapping[str, object]) -> Row:
    """Retain app-specific public columns and remove credentials and protected metadata."""
    return {key: value for key, value in row.items() if key not in _SENSITIVE}


def _failure(
    reason: FailureReason, key: str, message: str, user_id: str | None = None
) -> ProvisioningFailure:
    result: ProvisioningFailure = {
        "status": "failed",
        "reason": reason,
        "errorKey": key,
        "error": message,
    }
    if user_id:
        result["id"] = user_id
    return result


def _lookup_failed(user_id: str | None = None) -> ProvisioningFailure:
    return _failure(
        "lookupFailed", "user.error.failedToReadUser", "Failed to read user", user_id
    )


def _hash_failed(user_id: str | None = None) -> ProvisioningFailure:
    return _failure(
        "credentialsFailed",
        "user.error.failedToHashPassword",
        "Failed to hash password",
        user_id,
    )


def _partial(
    user_id: str, message: str, password_required: bool
) -> PartialProvisioning:
    return {
        "status": "partial",
        "reason": "credentialsFailed",
        "errorKey": "user.error.failedToCreateUser",
        "error": message,
        "id": user_id,
        "recovery": {"id": user_id, "passwordRequired": password_required},
    }


def _provisioned(
    status: Literal["created", "completed", "existing"], row: Row, has_password: bool
) -> ProvisionedUser:
    return {
        "status": status,
        "id": str(row["id"]),
        "props": strip_sensitive_user_columns(row),
        "hasPassword": has_password,
    }


def _email(value: object) -> str | None:
    return (value.strip().lower() or None) if isinstance(value, str) else None


class _Provisioner:
    def __init__(
        self, store: DataStore, passwords: PasswordProvider, resource: Resource
    ) -> None:
        self.store = store
        self.passwords = passwords
        self.resource = resource
        self.table = resource.table_name
        self.secrets = self.table + "Secrets"

    async def find(
        self, username: str | None, email: str | None
    ) -> ProvisionResult | None:
        try:
            named = (
                await self.store.find_one(self.table, username=username)
                if username
                else None
            )
            addressed = (
                await self.store.find_one(self.table, email=email) if email else None
            )
        except Exception:  # noqa: BLE001 - backend errors must never expose SQL or account data
            return _lookup_failed()
        if named and addressed and named["id"] != addressed["id"]:
            return _failure(
                "conflict",
                "user.error.usernameEmailConflict",
                "The username and the email belong to two different existing accounts.",
            )
        observed = named or addressed
        if observed is None:
            return None
        user_id = str(observed["id"])
        try:
            credential = await self.store.find_by_id(self.secrets, user_id)
        except Exception:  # noqa: BLE001 - classified as a lookup failure without driver details
            return _lookup_failed(user_id)
        return _provisioned(
            "existing", observed, bool(credential and credential.get("passwordHash"))
        )

    async def complete(
        self,
        user_id: str,
        username: str | None,
        email: str | None,
        password: str | None,
    ) -> ProvisionResult:
        try:
            row = await self.store.find_by_id(self.table, user_id)
        except Exception:  # noqa: BLE001 - classified as a lookup failure
            return _lookup_failed()
        if row is None:
            return _failure(
                "completeTargetMissing",
                "user.error.completeTargetMissing",
                "No account exists with the id supplied as completeId.",
            )
        if (username and row.get("username") != username) or (
            email and _email(row.get("email")) != email
        ):
            return _failure(
                "completeIdentityMismatch",
                "user.error.completeIdentityMismatch",
                "The supplied username or email does not identify the completeId account.",
            )
        if row.get("oauthServer"):
            return _failure(
                "completeNotOwned",
                "user.error.completeNotOwned",
                "The completeId account signs in through OAuth; its credentials are not provisioned here.",
            )
        try:
            secrets = await self.store.find_by_id(self.secrets, user_id)
        except Exception:  # noqa: BLE001 - classified as a lookup failure
            return _lookup_failed(user_id)
        observed = secrets.get("passwordHash") if secrets else None
        if observed or (secrets is not None and password is None):
            return _provisioned("existing", row, bool(observed))
        fields: Row = {"id": user_id}
        if password is not None:
            try:
                fields["passwordHash"] = await hash_account_password(
                    self.passwords, password
                )
            except Exception:  # noqa: BLE001 - password providers can raise arbitrary errors
                return _hash_failed(user_id)
        if secrets is not None:
            try:
                changed = await self.store.update(
                    self.secrets,
                    {"passwordHash": fields["passwordHash"]},
                    id=user_id,
                    passwordHash=observed,
                )
            except Exception:  # noqa: BLE001 - preserve the original credential on write failure
                return _hash_failed(user_id)
        else:
            try:
                changed = await self.store.create(self.secrets, fields)
            except Exception:  # noqa: BLE001 - a competing insert may have won
                changed = None
        if changed is not None:
            return _provisioned("completed", row, password is not None)
        try:
            committed = await self.store.find_by_id(self.secrets, user_id)
        except Exception:  # noqa: BLE001 - classified as a lookup failure
            return _lookup_failed(user_id)
        if committed is not None:
            return _provisioned("existing", row, bool(committed.get("passwordHash")))
        return _partial(
            user_id,
            f"The {self.secrets} row changed while this call was completing it.",
            password is not None,
        )

    async def create(
        self, row: Row, username: str | None, email: str | None, password: str | None
    ) -> ProvisionResult:
        user_id = str(row["id"])
        credential: Row = {"id": user_id}
        if password is not None:
            try:
                credential["passwordHash"] = await hash_account_password(
                    self.passwords, password
                )
            except Exception:  # noqa: BLE001 - password providers can raise arbitrary errors
                return _hash_failed()
        transactional = False
        wrote_user = False
        try:
            async with AsyncExitStack() as transaction:
                try:
                    await transaction.enter_async_context(self.store.transaction())
                    transactional = True
                except NotImplementedError:
                    # D1 can commit each statement but has no interactive transaction.
                    pass
                await self.store.create(self.table, row)
                wrote_user = True
                await self.store.create(self.secrets, credential)
        except Exception:  # noqa: BLE001 - classify the failed phase without returning account data
            if wrote_user:
                message = f"Failed to insert the {self.secrets} row."
                if not transactional:
                    return _partial(user_id, message, password is not None)
                return _failure(
                    "credentialsFailed", "user.error.failedToCreateUser", message
                )
            if raced := await self.find(username, email):
                return raced
            return _failure(
                "userNotCreated",
                "resource.error.unableToCreate",
                f"Unable to create {self.resource.name}.",
            )
        return _provisioned("created", row, password is not None)


async def provision_user(
    store: DataStore,
    passwords: PasswordProvider,
    props: Mapping[str, object],
    *,
    password: object = _MISSING,
    complete_id: str | None = None,
    resource: Resource = USER_RESOURCE,
) -> ProvisionResult:
    """Create a trusted server-side account, or complete its uncommitted credential row."""
    if password is not _MISSING:
        if not isinstance(password, str):
            return _failure(
                "invalidPassword", "user.error.passwordRequired", "Password is required"
            )
        length = len(password.encode("utf-16-le", "surrogatepass")) // 2
        if length < 8:
            return _failure(
                "invalidPassword",
                "user.error.passwordTooShort",
                "Password must be at least 8 characters",
            )
        if length > 1024:
            return _failure(
                "invalidPassword",
                "user.error.passwordTooLong",
                "Password must be at most 1024 characters",
            )
    selected_password = cast(str, password) if password is not _MISSING else None
    candidate = dict(props)
    for name in ("username", "email"):
        if (supplied := candidate.pop(name, None)) is not None:
            value = js_string(supplied).strip()
            if value:
                candidate[name] = (
                    value[:255] if name == "username" else value.lower()[:1023]
                )
    timestamp = datetime.now(UTC)
    identity = uuid4()
    try:
        model = resource.schema.model_validate(
            {
                **candidate,
                "id": identity,
                "createdAt": timestamp,
                "updatedAt": timestamp,
            }
        )
    except ValidationError:
        return _failure(
            "invalidProps", "resource.error.unknownError", "Invalid user properties."
        )
    row = {
        key: value
        for key, value in model.model_dump().items()
        if value is not None or key in model.model_fields_set
    }
    username = row.pop("username", None) or None
    email = _email(row.pop("email", None))
    if not username and not email:
        return _failure(
            "identityRequired",
            "user.error.identityRequired",
            "Provisioning needs a username or an email to identify the account.",
        )
    if username is not None and (
        not isinstance(username, str) or not USERNAME_RE.fullmatch(username)
    ):
        return _failure(
            "invalidUsername", "user.error.usernameInvalid", "Invalid username"
        )
    operation = _Provisioner(store, passwords, resource)
    if complete_id is not None:
        return await operation.complete(complete_id, username, email, selected_password)
    if existing := await operation.find(username, email):
        return existing
    row.update(id=str(identity), createdAt=timestamp, updatedAt=timestamp)
    if username is not None:
        row["username"] = username
    if email is not None:
        row["email"] = email
    return await operation.create(row, username, email, selected_password)
