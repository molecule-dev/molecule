"""Application-scoped parent access policies for polymorphic resources."""

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from inspect import isawaitable
from typing import Literal

from molecule_api.permissions import Permissions
from molecule_api.session import Session

Action = Literal["read", "create", "moderate"]
logger = logging.getLogger(__name__)


async def can_manage(session: Session, permissions: Permissions, resource: str) -> bool:
    """Check signed administrator claims and the application's permission bond."""
    if session.has_admin_claim(f"{resource}:manage"):
        return True
    try:
        return (
            permissions.has_provider()
            and await permissions.can(
                f"user:{session.user_id}",
                "manage",
                resource,
            )
            is True
        )
    except Exception:  # noqa: BLE001 - provider failures cannot grant access
        logger.debug("Resource management permissions check failed")
        return False


@dataclass(frozen=True)
class ResourceAccess:
    """Operation, parent identifier, and optional viewer supplied to a policy."""

    resource_type: str
    resource_id: str
    action: Action
    viewer_id: str | None = None


AccessPolicy = Callable[[ResourceAccess], bool | Awaitable[bool]]


class ResourceAccessPolicies:
    """Resolve exact and wildcard policies, denying uncovered types when configured."""

    def __init__(self) -> None:
        self._checks: dict[str, AccessPolicy] = {}

    def register(
        self, resource_type: str, check: AccessPolicy, *, replace: bool = True
    ) -> None:
        """Register a policy or preserve a policy already supplied by an app."""
        if replace or resource_type not in self._checks:
            self._checks[resource_type] = check

    def unregister(self, resource_type: str) -> None:
        """Remove a policy for a particular resource type."""
        self._checks.pop(resource_type, None)

    def clear(self) -> None:
        """Remove all policies for the current application."""
        self._checks.clear()

    def __bool__(self) -> bool:
        """Report whether the application has activated a resource access policy."""
        return bool(self._checks)

    def get(self, resource_type: str) -> AccessPolicy | None:
        """Find the named policy before consulting the wildcard policy."""
        return self._checks.get(resource_type, self._checks.get("*"))

    async def allows(self, access: ResourceAccess) -> bool:
        """Evaluate the selected policy, including asynchronous policies."""
        check = self.get(access.resource_type)
        if check is None:
            return not self._checks
        allowed = check(access)
        return bool(await allowed if isawaitable(allowed) else allowed)


@dataclass(frozen=True)
class ResourceOwnership:
    resource_type: str
    resource_id: str
    user_id: str


type OwnershipResolver = Callable[[ResourceOwnership], bool | Awaitable[bool]]


class OwnershipResolvers:
    """Resolve ownership separately for each parent resource type."""

    def __init__(self) -> None:
        self._resolvers: dict[str, OwnershipResolver] = {}

    def register(self, resource_type: str, resolver: OwnershipResolver) -> None:
        self._resolvers[resource_type] = resolver

    def get(self, resource_type: str) -> OwnershipResolver | None:
        return self._resolvers.get(resource_type)

    def unregister(self, resource_type: str) -> bool:
        return self._resolvers.pop(resource_type, None) is not None

    def clear(self) -> None:
        self._resolvers.clear()

    async def allows(self, context: ResourceOwnership) -> bool:
        resolver = self.get(context.resource_type)
        if resolver is None:
            return False
        try:
            result = resolver(context)
            return (await result if isawaitable(result) else result) is True
        except Exception:  # noqa: BLE001 - resolver failures cannot grant access
            logger.warning("Resource ownership resolver failed")
            return False
