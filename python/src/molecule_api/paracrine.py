"""An application-scoped mailbox bond for local agent coordination."""

import re
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

PARACRINE_BOND_TYPE = "paracrine"
PARACRINE_BROADCAST = "*"
PARACRINE_AGENT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}")
type ParacrineAgentId = str


def is_paracrine_agent_id(value: object) -> bool:
    return isinstance(value, str) and PARACRINE_AGENT_ID.fullmatch(value) is not None


ParacrineSendInput = TypedDict(
    "ParacrineSendInput",
    {
        "from": ParacrineAgentId,
        "to": ParacrineAgentId,
        "subject": NotRequired[str],
        "body": str,
        "threadId": NotRequired[str],
    },
)


class ParacrineMessage(ParacrineSendInput):
    id: str
    sentAt: str


ParacrineQuery = TypedDict(
    "ParacrineQuery",
    {
        "for": ParacrineAgentId,
        "since": NotRequired[str],
        "unreadOnly": NotRequired[bool],
        "subjectPrefix": NotRequired[str],
    },
)


ParacrineRead = TypedDict(
    "ParacrineRead",
    {"messageId": str, "by": ParacrineAgentId, "at": str},
)


class ParacrinePurgeOptions(TypedDict):
    before: str
    includeReceipts: NotRequired[bool]


@runtime_checkable
class ParacrineProvider(Protocol):
    name: str

    async def send(self, message: ParacrineSendInput) -> ParacrineMessage: ...
    async def receive(self, query: ParacrineQuery) -> list[ParacrineMessage]: ...
    async def ack(self, message_id: str, by: ParacrineAgentId) -> None: ...
    async def reads(self, message_id: str) -> list[ParacrineRead]: ...
    async def purge(self, options: ParacrinePurgeOptions) -> int: ...


class Paracrine:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: ParacrineProvider) -> None:
        self._bonds.bond(PARACRINE_BOND_TYPE, provider)

    def get_provider(self) -> ParacrineProvider | None:
        return self.require_provider() if self.has_provider() else None

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(PARACRINE_BOND_TYPE)

    def require_provider(self) -> ParacrineProvider:
        provider = self._bonds.get(PARACRINE_BOND_TYPE)
        if provider is None:
            raise LookupError(
                "No paracrine store is bonded. Bond a provider with set_provider."
            )
        if not isinstance(provider, ParacrineProvider):
            raise TypeError(
                "The bonded store does not implement the Paracrine contract"
            )
        return provider
