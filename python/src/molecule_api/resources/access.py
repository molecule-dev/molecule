"""Application-scoped parent access policies for polymorphic resources."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from inspect import isawaitable
from typing import Literal

Action = Literal["read", "create", "moderate"]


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
