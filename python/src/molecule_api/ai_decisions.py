"""Typed decision questions, probability distributions and app-local providers."""

from asyncio import Event
from collections.abc import Mapping
from typing import (
    Literal,
    NotRequired,
    Protocol,
    TypedDict,
    overload,
    runtime_checkable,
)

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-decisions"
type DecisionState = str | Mapping[str, object] | list[object]


class ChoiceQuestion(TypedDict):
    type: Literal["choice"]
    instructions: str
    criteria: Mapping[str, str]


class ScoreQuestion(TypedDict):
    type: Literal["score"]
    instructions: str
    criteria: list[str]


class YesNoCriteria(TypedDict, total=False):
    yes: str
    no: str


class YesNoQuestion(TypedDict):
    type: Literal["yesNo"]
    instructions: str
    criteria: NotRequired[YesNoCriteria]


type DecisionQuestion = ChoiceQuestion | ScoreQuestion | YesNoQuestion


class AnswerBase(TypedDict):
    confidence: float
    lowConfidence: NotRequired[bool]


class ChoiceAnswer(AnswerBase):
    type: Literal["choice"]
    choice: str
    probabilities: dict[str, float]


class ScoreAnswer(AnswerBase):
    type: Literal["score"]
    score: float
    level: int
    probabilities: list[float]


class YesNoAnswer(AnswerBase):
    type: Literal["yesNo"]
    probability: float
    answer: bool


type DecisionAnswer = ChoiceAnswer | ScoreAnswer | YesNoAnswer


class DecisionImage(TypedDict):
    mimeType: str
    data: str


class DecideInput(TypedDict):
    state: DecisionState
    questions: Mapping[str, DecisionQuestion]
    images: NotRequired[list[DecisionImage]]
    model: NotRequired[str]
    minConfidence: NotRequired[float]
    signal: NotRequired[Event]


class DecisionUsage(TypedDict):
    inputTokens: float
    outputTokens: float


class DecideResult(TypedDict):
    answers: dict[str, DecisionAnswer]
    model: NotRequired[str]
    usage: NotRequired[DecisionUsage]


@runtime_checkable
class AIDecisionsProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def decide(self, input: DecideInput) -> DecideResult: ...


class AIDecisions:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    @overload
    def set_provider(self, provider: AIDecisionsProvider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: AIDecisionsProvider, /) -> None: ...

    def set_provider(
        self,
        name_or_provider: str | AIDecisionsProvider,
        provider: AIDecisionsProvider | None = None,
        /,
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named AI decisions bond requires a provider")
            self.bonds.bond(BOND_TYPE, name_or_provider, provider)
            if not self.bonds.is_bonded(BOND_TYPE):
                self.bonds.bond(BOND_TYPE, provider)
        else:
            self.bonds.bond(BOND_TYPE, name_or_provider)

    @staticmethod
    def _provider(value: object) -> AIDecisionsProvider:
        if not isinstance(value, AIDecisionsProvider):
            raise TypeError("The AI decisions bond must implement AIDecisionsProvider")
        return value

    def get_provider(self) -> AIDecisionsProvider | None:
        default = self.bonds.get(BOND_TYPE)
        if default is not None:
            return self._provider(default)
        named = self.bonds.get_all(BOND_TYPE)
        return self._provider(next(iter(named.values()))) if len(named) == 1 else None

    def get_provider_by_name(self, name: str) -> AIDecisionsProvider | None:
        provider = self.bonds.get(BOND_TYPE, name)
        return self._provider(provider) if provider is not None else None

    def get_all_providers(self) -> dict[str, AIDecisionsProvider]:
        return {
            name: self._provider(value)
            for name, value in self.bonds.get_all(BOND_TYPE).items()
        }

    def has_provider(self, name: str | None = None) -> bool:
        return (
            self.bonds.is_bonded(BOND_TYPE, name)
            if name
            else self.get_provider() is not None
        )

    def require_provider(self) -> AIDecisionsProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(
                "AI decisions provider is not configured. Bond a provider first."
            )
        return provider

    async def decide(self, input: DecideInput) -> DecideResult:
        return await self.require_provider().decide(input)
