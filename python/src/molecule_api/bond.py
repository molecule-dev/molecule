"""Application-scoped singleton and named provider registration."""

from collections.abc import Mapping
from typing import TypeVar, cast, overload

T = TypeVar("T")
_MISSING = object()


class BondRegistry:
    """Keep swappable providers isolated between Molecule applications."""

    def __init__(self) -> None:
        self._singletons: dict[str, object] = {}
        self._named: dict[str, dict[str, object]] = {}

    @overload
    def bond(self, category: str, provider: object, /) -> None: ...

    @overload
    def bond(self, category: str, name: str, provider: object, /) -> None: ...

    def bond(
        self, category: str, name_or_provider: object, provider: object = _MISSING, /
    ) -> None:
        """Register a singleton or a named provider without coupling their lifetimes."""
        if provider is _MISSING:
            self._singletons[category] = name_or_provider
        elif isinstance(name_or_provider, str):
            self._named.setdefault(category, {})[name_or_provider] = provider
        else:
            raise TypeError("A named bond requires a string name")

    def get(self, category: str, name: str | None = None) -> object | None:
        """Return the provider, if registered."""
        return self._providers(category, name).get(category if name is None else name)

    def require(
        self, category: str, name: str | None = None, *, as_type: type[T] = object
    ) -> T:
        """Retrieve a provider and check its optional runtime protocol."""
        providers = self._providers(category, name)
        key = category if name is None else name
        if key not in providers:
            raise LookupError(f"No provider bonded for {category!r} ({name!r})")
        provider = providers[key]
        if not isinstance(provider, as_type):
            raise TypeError(
                f"Provider for {category!r} must implement {as_type.__name__}"
            )
        return cast(T, provider)

    def get_all(self, category: str) -> Mapping[str, object]:
        """Return a snapshot of the named providers in a category."""
        return dict(self._named.get(category, {}))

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
        if name is not None and not providers:
            self._named.pop(category, None)
        return True

    def unbond_all(self, category: str) -> None:
        """Remove all registrations in a category."""
        self._named.pop(category, None)
        self._singletons.pop(category, None)

    def clear(self) -> None:
        """Remove all providers."""
        self._singletons.clear()
        self._named.clear()

    def _providers(self, category: str, name: str | None) -> dict[str, object]:
        return self._singletons if name is None else self._named.get(category, {})
