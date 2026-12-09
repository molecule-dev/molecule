"""Tier registries, cached plan state, and FastAPI entitlement dependencies."""

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from inspect import isawaitable
from time import time
from typing import Protocol, TypeGuard, runtime_checkable

from fastapi import Request

from molecule_api.bond import BondRegistry
from molecule_api.database import Database, DataStore
from molecule_api.i18n import I18n
from molecule_api.session import Sessions

BOND_TYPE = "entitlements"
_CACHE_KEY = "entitlements-cache"
type PlanLoader = Callable[[str], Awaitable[Mapping[str, object] | None]]
type EffectivePlanKey = Callable[[str | None, str | None, str], str | None]
type UserResolver = Callable[[Request], Awaitable[str | None]]


class _Unchanged:
    pass


_UNCHANGED = _Unchanged()


@dataclass(frozen=True)
class Tier[Limits]:
    plan_key: str
    category: str
    name: str
    limits: Limits


@runtime_checkable
class TierRegistryProvider[Limits](Protocol):
    def find_tier(self, plan_key: str | None) -> Tier[Limits]: ...

    def get_default_tier(self) -> Tier[Limits]: ...

    def get_all_tiers(self) -> Sequence[Tier[Limits]]: ...

    def get_category_rank(self, category: str) -> int | None: ...

    def get_next_category(self, category: str) -> str | None: ...


class TierRegistry[Limits]:
    """Resolve plan keys and category upgrades from an application's tier configuration."""

    def __init__(
        self,
        tiers: Mapping[str, Tier[Limits]],
        default_plan_key: str,
        categories: Sequence[str],
        *,
        bonds: BondRegistry | None = None,
    ) -> None:
        locale = I18n(bonds if bonds is not None else BondRegistry())
        if default_plan_key not in tiers:
            raise ValueError(
                locale.translate(
                    "entitlements.error.missingDefaultTier",
                    {"planKey": default_plan_key},
                    default='defineTiers: defaultPlanKey "{{planKey}}" not found in tiers record.',
                )
            )
        self._tiers = dict(tiers)
        self._default = tiers[default_plan_key]
        self._categories = tuple(categories)
        self._ranks = {category: rank for rank, category in enumerate(categories)}
        for key, tier in tiers.items():
            if tier.category not in self._ranks:
                raise ValueError(
                    locale.translate(
                        "entitlements.error.missingCategory",
                        {"planKey": key, "category": tier.category},
                        default='defineTiers: tier "{{planKey}}" has category "{{category}}" which is not in categoryOrder.',
                    )
                )

    def find_tier(self, plan_key: str | None) -> Tier[Limits]:
        return (
            self._tiers.get(plan_key, self._default)
            if plan_key is not None
            else self._default
        )

    def get_default_tier(self) -> Tier[Limits]:
        return self._default

    def get_all_tiers(self) -> list[Tier[Limits]]:
        return list(self._tiers.values())

    def get_category_rank(self, category: str) -> int | None:
        return self._ranks.get(category)

    def get_next_category(self, category: str) -> str | None:
        rank = self.get_category_rank(category)
        return (
            self._categories[rank + 1]
            if rank is not None and rank + 1 < len(self._categories)
            else None
        )


def define_tiers[Limits](
    tiers: Mapping[str, Tier[Limits]],
    *,
    default_plan_key: str,
    category_order: Sequence[str],
    bonds: BondRegistry | None = None,
) -> TierRegistry[Limits]:
    return TierRegistry(tiers, default_plan_key, category_order, bonds=bonds)


@dataclass(frozen=True)
class PlanState:
    plan_key: str | None
    plan_expires_at: str | None


@dataclass(frozen=True)
class _PlanEntry:
    state: PlanState
    expiry: float


def _expiry(value: object) -> tuple[str | None, float | None]:
    if isinstance(value, datetime):
        at = value
    elif isinstance(value, str) and value:
        try:
            at = datetime.fromisoformat(value)
        except ValueError:
            return value, None
    else:
        return None, None
    if at.tzinfo is None:
        at = at.replace(tzinfo=UTC)
    stored = (
        value
        if isinstance(value, str)
        else at.astimezone(UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    return stored, at.timestamp()


class PlanCache:
    """Cache plan state with bounded insertion order and subscription expiry."""

    def __init__(
        self,
        load: PlanLoader,
        *,
        ttl_ms: int = 300_000,
        max_entries: int = 50_000,
        effective_plan_key: EffectivePlanKey | None = None,
        clock: Callable[[], float] = time,
    ) -> None:
        self._load = load
        self._clock = clock
        self._items: dict[str, _PlanEntry] = {}
        self._generation = 0
        self.configure(
            ttl_ms=ttl_ms,
            max_entries=max_entries,
            effective_plan_key=effective_plan_key,
        )

    def configure(
        self,
        *,
        ttl_ms: int | None = None,
        max_entries: int | None = None,
        effective_plan_key: EffectivePlanKey | _Unchanged | None = _UNCHANGED,
    ) -> None:
        if ttl_ms is not None:
            self._ttl = max(0, ttl_ms) / 1000
        if max_entries is not None:
            self._max = max(0, max_entries)
        if not isinstance(effective_plan_key, _Unchanged):
            self._resolve = effective_plan_key

    def size(self) -> int:
        return len(self._items)

    def clear(self) -> None:
        self._generation += 1
        self._items.clear()

    def invalidate(self, user_id: str) -> None:
        self._generation += 1
        self._items.pop(user_id, None)

    def sweep(self) -> None:
        now = self._clock()
        for key in [key for key, item in self._items.items() if item.expiry <= now]:
            del self._items[key]

    async def get_cached_plan_state(self, user_id: str) -> PlanState:
        started = self._clock()
        if (cached := self._items.get(user_id)) is not None and cached.expiry > started:
            return cached.state
        generation = self._generation
        user = await self._load(user_id) or {}
        now = self._clock()
        stored = user.get("planKey")
        key = stored if isinstance(stored, str) else None
        expires_at, expiry = _expiry(user.get("planExpiresAt"))
        if user.get("isAnonymous") in (True, 1):
            key = "anonymous"
        else:
            if expires_at is not None and (expiry is None or expiry <= now):
                key = None
            if self._resolve is not None:
                key = self._resolve(key, expires_at, user_id)
        state = PlanState(key, expires_at)
        deadline = now + self._ttl
        if key and key != "anonymous" and expiry is not None and expiry > now:
            deadline = min(deadline, expiry)
        if self._max and deadline > now and self._generation == generation:
            self._items.pop(user_id, None)
            while len(self._items) >= self._max:
                self._items.pop(next(iter(self._items)))
            self._items[user_id] = _PlanEntry(state, deadline)
        return state

    async def get_cached_plan_key(self, user_id: str) -> str | None:
        return (await self.get_cached_plan_state(user_id)).plan_key


class EntitlementError(Exception):
    def __init__(self, status: int, payload: Mapping[str, object]) -> None:
        super().__init__(str(payload["error"]))
        self.status = status
        self.payload = payload


def _number(value: object) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


async def _session_user(request: Request) -> str | None:
    sessions = getattr(request.app.state, "sessions", None)
    return await sessions.viewer(request) if isinstance(sessions, Sessions) else None


class Entitlements[Limits]:
    """Access the app's tier registry and create session-aware route dependencies."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds
        self.bonds.expect_bond(BOND_TYPE)

    def set_provider(self, registry: TierRegistryProvider[Limits]) -> None:
        self.bonds.bond(BOND_TYPE, registry)

    def get_provider(self) -> TierRegistryProvider[Limits]:
        try:
            return self.bonds.require(BOND_TYPE, as_type=TierRegistryProvider)
        except LookupError as error:
            message = self._translate(
                "entitlements.error.noProvider",
                "Entitlements provider not configured. Call setProvider(tierRegistry) at startup.",
            )
            raise LookupError(message) from error

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def set_plan_cache(self, cache: PlanCache) -> None:
        self.bonds.bond(_CACHE_KEY, cache)

    def invalidate_plan(self, user_id: str) -> None:
        """Drop a changed user's entry if this application has created the cache."""
        cache = self.bonds.get(_CACHE_KEY)
        if isinstance(cache, PlanCache):
            cache.invalidate(user_id)

    def get_plan_cache(self) -> PlanCache:
        existing = self.bonds.get(_CACHE_KEY)
        if isinstance(existing, PlanCache):
            return existing
        store = DataStore(self.bonds.require("database", as_type=Database))

        async def load(user_id: str) -> Mapping[str, object] | None:
            return await store.find_one("users", id=user_id)

        cache = PlanCache(load)
        self.set_plan_cache(cache)
        return cache

    async def get_effective_tier(self, user_id: str | None = None) -> Tier[Limits]:
        registry = self.get_provider()
        if user_id is None:
            return registry.get_default_tier()
        return registry.find_tier(
            await self.get_plan_cache().get_cached_plan_key(user_id)
        )

    def build_limit_error(
        self,
        limit_type: str,
        category: str,
        limit: float,
        *,
        upgraded_limit: Callable[[Limits], int | float | None] | None = None,
        retry_after: int | None = None,
        message: str | None = None,
    ) -> dict[str, object]:
        registry = self.get_provider()
        next_category = registry.get_next_category(category)
        signup = category == "anonymous"
        if message is None:
            values = {
                "limitType": limit_type,
                "currentLimit": limit,
                "currentTier": category,
            }
            if signup:
                key = "entitlements.error.limitExceededSignup"
                fallback = (
                    "Limit reached ({{currentLimit}}). Create a free account for more."
                )
            else:
                key = "entitlements.error.limitExceeded"
                fallback = (
                    "Limit reached ({{currentLimit}}). Upgrade your plan for more."
                )
            message = self._translate(key, fallback, values)
        upgraded = None
        if next_category and upgraded_limit is not None:
            next_tier = next(
                (
                    tier
                    for tier in registry.get_all_tiers()
                    if tier.category == next_category
                ),
                None,
            )
            if next_tier is not None and _number(
                value := upgraded_limit(next_tier.limits)
            ):
                upgraded = value
        payload: dict[str, object] = {
            "error": message,
            "limitType": limit_type,
            "currentLimit": limit,
            "upgradedLimit": upgraded,
            "currentTier": category,
            "upgradeTier": next_category,
            "requiresSignup": signup,
        }
        if retry_after is not None:
            payload["retryAfter"] = retry_after
        return payload

    def _translate(
        self, key: str, fallback: str, values: Mapping[str, object] | None = None
    ) -> str:
        return I18n(self.bonds).translate(key, values, default=fallback)

    async def _require_user(self, request: Request, resolve: UserResolver) -> str:
        user_id = await resolve(request)
        if not user_id:
            message = self._translate(
                "entitlements.error.unauthenticated", "Authentication required."
            )
            raise EntitlementError(401, {"error": message})
        return user_id

    def require_category(
        self, *allowed: str, resolve_user: UserResolver = _session_user
    ) -> Callable[[Request], Awaitable[None]]:
        async def enforce(request: Request) -> None:
            user_id = await self._require_user(request, resolve_user)
            tier = await self.get_effective_tier(user_id)
            if tier.category not in allowed:
                raise EntitlementError(
                    403, self.build_limit_error("category", tier.category, 0)
                )

        return enforce

    def require_category_at_least(
        self, minimum: str, *, resolve_user: UserResolver = _session_user
    ) -> Callable[[Request], Awaitable[None]]:
        async def enforce(request: Request) -> None:
            user_id = await self._require_user(request, resolve_user)
            tier = await self.get_effective_tier(user_id)
            registry = self.get_provider()
            required, rank = (
                registry.get_category_rank(minimum),
                registry.get_category_rank(tier.category),
            )
            if required is None or rank is None or rank < required:
                raise EntitlementError(
                    403,
                    self.build_limit_error("categoryAtLeast", tier.category, rank or 0),
                )

        return enforce

    def enforce_limit(
        self,
        limit_type: str,
        get_limit: Callable[[Limits], int | float],
        get_current: Callable[[str, Request], int | float | Awaitable[int | float]],
        *,
        status: int = 403,
        resolve_user: UserResolver = _session_user,
    ) -> Callable[[Request], Awaitable[None]]:
        async def enforce(request: Request) -> None:
            user_id = await self._require_user(request, resolve_user)
            tier = await self.get_effective_tier(user_id)
            limit = get_limit(tier.limits)
            usage = get_current(user_id, request)
            current = await usage if isawaitable(usage) else usage
            if current >= limit:
                raise EntitlementError(
                    status,
                    self.build_limit_error(
                        limit_type, tier.category, limit, upgraded_limit=get_limit
                    ),
                )

        return enforce
