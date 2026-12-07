"""Health-aware round-robin selection with per-host cursors."""

from collections.abc import Callable, Sequence
from itertools import chain
from math import floor
from threading import RLock
from time import monotonic_ns

from molecule_api.upstream_balancer import UpstreamMember

DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS = 10_000


def upstream_key(member: UpstreamMember) -> str:
    return f"{member['host']}:{member['port']}"


class DefaultUpstreamBalancer:
    name = "default"

    def __init__(
        self,
        *,
        failure_cooldown_ms: float = DEFAULT_UPSTREAM_FAILURE_COOLDOWN_MS,
        now: Callable[[], float] | None = None,
    ) -> None:
        self._cooldown = max(0, floor(failure_cooldown_ms))
        self._now = now if now is not None else lambda: monotonic_ns() / 1_000_000
        self._cursor: dict[str, int] = {}
        self._failures: dict[str, float] = {}
        self._draining: set[str] = set()
        self._guard = RLock()

    def is_suspect(self, member: UpstreamMember) -> bool:
        with self._guard:
            when = self._failures.get(upstream_key(member))
            return when is not None and self._now() - when < self._cooldown

    def is_draining(self, member: UpstreamMember) -> bool:
        with self._guard:
            return (
                member.get("draining") is True or upstream_key(member) in self._draining
            )

    def _unavailable(self, member: UpstreamMember) -> bool:
        return self.is_suspect(member) or self.is_draining(member)

    def pick[U: UpstreamMember](self, host: str, members: Sequence[U]) -> U:
        if not members:
            raise ValueError("The upstream set is empty")
        if len(members) == 1:
            return members[0]
        with self._guard:
            start = self._cursor.get(host, 0)
            chosen = start % len(members)
            for offset in range(len(members)):
                index = (start + offset) % len(members)
                if not self._unavailable(members[index]):
                    chosen = index
                    break
            self._cursor[host] = (chosen + 1) % len(members)
            return members[chosen]

    def pick_retry[U: UpstreamMember](
        self, host: str, avoid: U, members: Sequence[U]
    ) -> U:
        if not members:
            raise ValueError("The upstream set is empty")
        if len(members) == 1:
            return members[0]
        with self._guard:
            avoid_key = upstream_key(avoid)
            start = min(self._cursor.get(host, 0), len(members))
            chosen = None
            for index in chain(range(start, len(members)), range(start)):
                candidate = members[index]
                if upstream_key(candidate) == avoid_key:
                    continue
                if chosen is None:
                    chosen = index
                if not self._unavailable(candidate):
                    chosen = index
                    break
            if chosen is None:
                return members[0]
            self._cursor[host] = (chosen + 1) % len(members)
            return members[chosen]

    def note_failure(self, member: UpstreamMember) -> None:
        with self._guard:
            self._failures[upstream_key(member)] = self._now()

    def note_success(self, member: UpstreamMember) -> None:
        with self._guard:
            self._failures.pop(upstream_key(member), None)

    def mark_draining(self, key: str) -> None:
        with self._guard:
            self._draining.add(key)

    def clear_draining(self, key: str) -> None:
        with self._guard:
            self._draining.discard(key)

    def reset(self) -> None:
        with self._guard:
            self._cursor.clear()
            self._failures.clear()
            self._draining.clear()
