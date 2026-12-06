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
            {
                "kind": "identify",
                "event": "user.identified",
                "userId": user["userId"],
                "properties": defined_fields(
                    {
                        **user.get("traits", {}),
                        "email": user.get("email"),
                        "name": user.get("name"),
                    }
                ),
            }
        )

    async def track(self, event: AnalyticsEvent) -> None:
        self._ingest.ingest(
            defined_fields(
                {
                    "kind": "track",
                    "event": event["name"],
                    "userId": event.get("userId"),
                    "anonymousId": event.get("anonymousId"),
                    "properties": event.get("properties"),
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
                    "userId": page.get("userId"),
                    "anonymousId": page.get("anonymousId"),
                    "properties": defined_fields(
                        {
                            **page.get("properties", {}),
                            **{
                                key: page.get(key)
                                for key in (
                                    "name",
                                    "category",
                                    "url",
                                    "path",
                                    "referrer",
                                )
                            },
                        }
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
                    "properties": traits,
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
