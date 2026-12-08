"""Translate Molecule server-side analytics into Axiom event records."""

from collections.abc import Mapping

from molecule_api.analytics import (
    AnalyticsEvent,
    AnalyticsPage,
    AnalyticsUser,
    analytics_time,
)
from molecule_api.bonds.axiom_ingest import (
    AXIOM_SECRETS,
    AxiomIngester,
    AxiomOptions,
    defined_fields,
    stamped_options,
)


def _selected(fields: Mapping[str, object], *names: str) -> dict[str, object]:
    return {name: fields[name] for name in names if name in fields}


def _properties(
    base: Mapping[str, object], overrides: Mapping[str, object], *names: str
) -> dict[str, object]:
    return defined_fields(
        {
            **{key: value for key, value in base.items() if key not in names},
            **_selected(overrides, *names),
        }
    )


class AxiomAnalytics:
    secret_definitions = AXIOM_SECRETS

    def __init__(
        self,
        options: AxiomOptions | None = None,
        *,
        identity: Mapping[str, object] | None = None,
    ) -> None:
        self._ingest = AxiomIngester(stamped_options(options, identity or {}))

    @property
    def enabled(self) -> bool:
        return self._ingest.enabled

    @property
    def dataset(self) -> str | None:
        return self._ingest.dataset

    async def identify(self, user: AnalyticsUser) -> None:
        self._ingest.ingest(
            defined_fields(
                {
                    "kind": "identify",
                    "event": "user.identified",
                    "userId": user["userId"],
                    "properties": _properties(
                        user.get("traits", {}), user, "email", "name"
                    ),
                }
            )
        )

    async def track(self, event: AnalyticsEvent) -> None:
        self._ingest.ingest(
            defined_fields(
                {
                    "kind": "track",
                    "event": event["name"],
                    **_selected(event, "userId", "anonymousId", "properties"),
                    "_time": analytics_time(event.get("timestamp")),
                }
            )
        )

    async def page(self, page: AnalyticsPage) -> None:
        self._ingest.ingest(
            defined_fields(
                {
                    "kind": "page",
                    "event": "page.view",
                    **_selected(page, "userId", "anonymousId"),
                    "properties": _properties(
                        page.get("properties", {}),
                        page,
                        "name",
                        "category",
                        "url",
                        "path",
                        "referrer",
                    ),
                }
            )
        )

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        self._ingest.ingest(
            defined_fields(
                {
                    "kind": "group",
                    "event": "group",
                    "groupId": group_id,
                    **({"properties": traits} if traits is not None else {}),
                }
            )
        )

    async def flush(self) -> None:
        await self._ingest.flush()

    def stats(self) -> dict[str, int]:
        return self._ingest.stats()

    async def shutdown(self, *, deadline_ms: int = 5000) -> None:
        await self._ingest.shutdown(deadline_ms=deadline_ms)

    async def close(self) -> None:
        await self.shutdown()
