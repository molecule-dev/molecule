"""Application-scoped singleton and named provider registration."""

from collections.abc import Mapping
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, TypeVar, overload

if TYPE_CHECKING:
    from molecule_api.analytics import Analytics
    from molecule_api.logger import Logs

T = TypeVar("T")
_MISSING = object()


@dataclass(frozen=True)
class BondConfig:
    strict: bool = False
    verbose: bool = False


@dataclass(frozen=True)
class ProviderRegistry:
    singletons: dict[str, object]
    named: dict[str, dict[str, object]]


class BondRegistry:
    """Keep swappable providers isolated between Molecule applications."""

    def __init__(self) -> None:
        self._singletons: dict[str, object] = {}
        self._named: dict[str, dict[str, object]] = {}
        self._expected: dict[str, None] = {}
        self.registry = ProviderRegistry(self._singletons, self._named)
        self.config = BondConfig()

    def configure(
        self, *, strict: bool | None = None, verbose: bool | None = None
    ) -> None:
        self.config = replace(
            self.config,
            strict=self.config.strict if strict is None else strict,
            verbose=self.config.verbose if verbose is None else verbose,
        )

    @overload
    def bond(self, category: str, provider: object, /) -> None: ...

    @overload
    def bond(self, category: str, name: str, provider: object, /) -> None: ...

    def bond(
        self, category: str, name_or_provider: object, provider: object = _MISSING, /
    ) -> None:
        """Register a singleton or a named provider without coupling their lifetimes."""
        if provider is _MISSING:
            self.bond_singleton(category, name_or_provider)
        elif isinstance(name_or_provider, str):
            self.bond_named(category, name_or_provider, provider)
        else:
            raise TypeError("A named bond requires a string name")

    def bond_singleton(self, category: str, provider: object) -> None:
        if provider is None:
            self.unbond(category)
        else:
            self._install(self._singletons, category, provider, category)

    def bond_named(self, category: str, name: str, provider: object) -> None:
        self._install(
            self._named.setdefault(category, {}), name, provider, f"{category}:{name}"
        )

    def _install(
        self, providers: dict[str, object], key: str, provider: object, label: str
    ) -> None:
        if self.config.strict and key in providers:
            raise ValueError(f"Provider {label!r} is already bonded")
        providers[key] = provider

    def get(self, category: str, name: str | None = None) -> object | None:
        """Return the provider, if registered."""
        return self._providers(category, name).get(category if name is None else name)

    @overload
    def require(self, category: str, name: str | None = None) -> object: ...

    @overload
    def require(
        self, category: str, name: str | None = None, *, as_type: type[T]
    ) -> T: ...

    def require(
        self, category: str, name: str | None = None, *, as_type: type[object] = object
    ) -> object:
        """Retrieve a provider and check its optional runtime protocol."""
        providers = self._providers(category, name)
        key = category if name is None else name
        if key not in providers:
            raise LookupError(f"No provider bonded for {category!r} ({name!r})")
        provider = providers[key]
        if (
            provider is None
            or provider is False
            or (type(provider) in (int, float, str) and not provider)
        ):
            raise LookupError(f"No provider bonded for {category!r} ({name!r})")
        if not isinstance(provider, as_type):
            raise TypeError(
                f"Provider for {category!r} must implement {as_type.__name__}"
            )
        return provider

    def get_all(self, category: str) -> Mapping[str, object]:
        """Return a snapshot of the named providers in a category."""
        return dict(self._named.get(category, {}))

    def get_all_named(self, category: str) -> dict[str, object]:
        return self._named.get(category, {})

    def get_singleton(self, category: str) -> object | None:
        return self.get(category)

    def get_named(self, category: str, name: str) -> object | None:
        return self.get(category, name)

    def require_singleton(self, category: str) -> object:
        return self.require(category)

    def require_named(self, category: str, name: str) -> object:
        return self.require(category, name)

    def is_bonded(self, category: str, name: str | None = None) -> bool:
        """Check whether a singleton or a given named provider exists."""
        return (category if name is None else name) in self._providers(category, name)

    def unbond(self, category: str, name: str | None = None) -> bool:
        """Remove a particular registration and return whether it was present."""
        providers = self._providers(category, name)
        key = category if name is None else name
        if key not in providers:
            return False
        del providers[key]
        return True

    def unbond_all(self, category: str) -> None:
        """Remove all registrations in a category."""
        self._named.pop(category, None)
        self._singletons.pop(category, None)

    def unbond_singleton(self, category: str) -> bool:
        return self.unbond(category)

    def unbond_named(self, category: str, name: str) -> bool:
        return self.unbond(category, name)

    def clear_providers(self, category: str) -> None:
        self.unbond_all(category)

    def clear(self) -> None:
        """Remove all providers."""
        self._singletons.clear()
        self._named.clear()

    def reset(self) -> None:
        self.clear()

    def expect_bond(self, category: str) -> None:
        self._expected[category] = None

    def unexpect_bond(self, category: str) -> None:
        self._expected.pop(category, None)

    def validate_bonds(self) -> None:
        missing: list[str] = []
        named_only: list[str] = []
        for category in self._expected:
            if category not in self._singletons:
                (named_only if self._named.get(category) else missing).append(category)
        problems = []
        if missing:
            problems.append(f"Missing required bond providers: {', '.join(missing)}")
        if named_only:
            problems.append(
                f"Bond providers expected as singletons: {', '.join(named_only)}"
            )
        if problems:
            raise LookupError("\n".join(problems))

    def get_logger(self) -> "Logs":
        from molecule_api.logger import Logs

        return Logs(self, gate_bound=False)

    def get_analytics(self) -> "Analytics":
        from molecule_api.analytics import Analytics

        return Analytics(self, optional=True)

    def _providers(self, category: str, name: str | None) -> dict[str, object]:
        return self._singletons if name is None else self._named.get(category, {})
