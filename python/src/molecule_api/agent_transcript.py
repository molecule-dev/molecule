"""Portable transcript shape and app-scoped transcript reader selection."""

from collections.abc import Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "agent-transcript"


class AgentFileWrite(TypedDict):
    path: str
    kind: Literal["create", "edit"]
    text: str
    complete: bool


class AgentTurn(TypedDict):
    role: Literal["user", "assistant"]
    text: str
    timestamp: NotRequired[str]
    model: NotRequired[str]
    files: list[AgentFileWrite]


class AgentSession(TypedDict):
    format: str
    harness: str
    harnessVersion: NotRequired[str]
    model: NotRequired[str]
    startedAt: NotRequired[str]
    turns: Sequence[AgentTurn]


class TranscriptInput(TypedDict):
    text: str
    fileName: NotRequired[str]


@runtime_checkable
class AgentTranscriptReader(Protocol):
    @property
    def format(self) -> str: ...
    @property
    def label(self) -> str: ...
    def detect(self, transcript: TranscriptInput) -> bool: ...
    def read(self, transcript: TranscriptInput) -> AgentSession: ...


class AgentTranscripts:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AgentTranscriptReader) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AgentTranscriptReader:
        return self.bonds.require(BOND_TYPE, as_type=AgentTranscriptReader)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def can_read_transcript(self, transcript: TranscriptInput) -> bool:
        return self.get_provider().detect(transcript)

    def read_transcript(self, transcript: TranscriptInput) -> AgentSession:
        return self.get_provider().read(transcript)
