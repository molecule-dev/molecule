"""User-resource enrollment and atomically consumed TOTP codes."""

from datetime import UTC, datetime

from pydantic import BaseModel

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError
from molecule_api.two_factor import TwoFactorProvider


class TwoFactorAction(BaseModel):
    """The enrollment operation and its optional one-time code."""

    action: str | None = None
    token: str | None = None


class UserTwoFactor:
    """Manage enrollment and prevent concurrent requests from reusing a TOTP code."""

    def __init__(
        self, store: DataStore, provider: TwoFactorProvider, name: str = "App"
    ) -> None:
        self.store = store
        self.provider = provider
        self.name = name

    async def consume(
        self,
        private: Row,
        token: str,
        *,
        login: bool = False,
        secret_field: str = "twoFactorSecret",
        fields: Row | None = None,
    ) -> None:
        """Verify a code, then compare and replace the saved counter in one write."""
        previous = private.get("lastTwoFactorTimeStep")
        try:
            result = await self.provider.verify(
                private[secret_field], token, after_time_step=previous
            )
        except ValueError:
            raise ApiError(
                500,
                "user.error.twoFactorVerificationUnavailable",
                "Two-factor verification unavailable.",
            ) from None
        if result.valid and result.time_step is not None:
            updated = await self.store.update(
                "usersSecrets",
                {**(fields or {}), "lastTwoFactorTimeStep": result.time_step},
                id=private["id"],
                lastTwoFactorTimeStep=previous,
                **{secret_field: private[secret_field]},
            )
            if updated is not None:
                return
        key = "user.error.invalidTwoFactorToken" if login else "user.error.invalidToken"
        raise ApiError(403, key, "Invalid two-factor token.")

    async def change(self, user_id: str, request: TwoFactorAction) -> Row:
        """Set up, enable, or disable two-factor authentication for a user."""
        action, token = request.action, request.token
        if action not in {"setup", "enable", "disable"}:
            raise ApiError(
                400,
                "user.error.invalidAction",
                "Invalid action. Use setup, enable, or disable.",
            )
        async with self.store.transaction():
            private = await self.store.find_one("usersSecrets", id=user_id)
            if private is None:
                raise ApiError(404, "user.error.notFound", "Not found.")
            if action == "setup":
                secret = self.provider.generate_secret()
                user = await self.store.find_one("users", id=user_id)
                username = (user or {}).get("username") or user_id
                urls = await self.provider.get_urls(username, self.name, secret)
                await self.store.update(
                    "usersSecrets", {"pendingTwoFactorSecret": secret}, id=user_id
                )
                return {**urls, "secret": secret}
            if not token:
                raise ApiError(400, "user.error.tokenRequired", "Token is required.")
            enable = action == "enable"
            secret_field = "pendingTwoFactorSecret" if enable else "twoFactorSecret"
            if not private[secret_field]:
                if enable:
                    raise ApiError(
                        400,
                        "user.error.noPendingTwoFactorSetup",
                        "No pending two-factor setup.",
                    )
                raise ApiError(
                    400, "user.error.twoFactorNotEnabled", "Two-factor is not enabled."
                )
            await self.consume(
                private,
                token,
                secret_field=secret_field,
                fields={
                    "twoFactorSecret": private[secret_field] if enable else None,
                    "pendingTwoFactorSecret": None,
                },
            )
            await self.store.update(
                "users",
                {"twoFactorEnabled": enable, "updatedAt": datetime.now(UTC)},
                id=user_id,
            )
            return {"twoFactorEnabled": enable}
