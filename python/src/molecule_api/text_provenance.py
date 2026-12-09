"""Attribution results from a document's original agent transcripts."""

from collections.abc import Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.agent_transcript import AgentSession
from molecule_api.bond import BondRegistry

BOND_TYPE = "text-provenance"


class AttributionOptions(TypedDict, total=False):
    minAiShare: float


class AttributionInput(TypedDict):
    paragraphs: Sequence[str]
    sessions: Sequence[AgentSession]
    options: NotRequired[AttributionOptions]


class ParagraphSource(TypedDict):
    session: int
    turn: int


class ParagraphAttribution(TypedDict):
    index: int
    origin: Literal["human", "ai"]
    words: int
    aiWords: int
    prompt: NotRequired[str]
    model: NotRequired[str]
    source: NotRequired[ParagraphSource]


class Attribution(TypedDict):
    paragraphs: list[ParagraphAttribution]
    words: int
    aiWords: int
    aiShare: float
    prompts: list[str]


@runtime_checkable
class TextProvenanceProvider(Protocol):
    def attribute(self, attribution: AttributionInput) -> Attribution: ...


class TextProvenance:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: TextProvenanceProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> TextProvenanceProvider:
        return self.bonds.require(BOND_TYPE, as_type=TextProvenanceProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def attribute_text(self, attribution: AttributionInput) -> Attribution:
        return self.get_provider().attribute(attribution)
