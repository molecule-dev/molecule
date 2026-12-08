"""Registry-backed activity events for development side-effect capture."""

import logging
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

logger = logging.getLogger(__name__)
BOND_TYPE = "activity-sink"
type ActivityType = Literal["email", "sms", "push", "webhook", "channel"]
type ActivityStatus = Literal["captured", "sent", "delivered", "failed"]


class ActivityEvent(TypedDict):
    id: str
    type: ActivityType
    status: ActivityStatus
    timestamp: str
    recipient: NotRequired[str]
    summary: NotRequired[str]
    payload: NotRequired[object]
    result: NotRequired[object]


@runtime_checkable
class ActivitySink(Protocol):
    async def record(self, event: ActivityEvent) -> None: ...


@runtime_checkable
class ActivityAware(Protocol):
    def set_default_activity(self, activity: "Activity") -> None: ...


class Activity:
    """Record a side effect when a sink is configured."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_sink(self, sink: ActivitySink) -> None:
        self._bonds.bond(BOND_TYPE, sink)

    def get_sink(self) -> ActivitySink | None:
        if self.has_sink():
            return self._bonds.require(BOND_TYPE, as_type=ActivitySink)
        return None

    def has_sink(self) -> bool:
        return self._bonds.is_bonded(BOND_TYPE)

    async def record(self, event: ActivityEvent) -> None:
        """Treat sink failures as best-effort and keep event contents private in logs."""
        await self.try_record(event)

    async def try_record(self, event: ActivityEvent) -> bool:
        """Report a sink failure without exposing its event or diagnostics."""
        try:
            sink = self.get_sink()
            if sink is not None:
                await sink.record(event)
            return True
        except Exception as error:  # noqa: BLE001 - optional activity sinks are best-effort
            logger.warning("Activity sink failed (%s).", type(error).__name__)
            return False
