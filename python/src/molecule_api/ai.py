"""App-scoped AI chat providers, stream events, and model capabilities."""

from asyncio import Event
from collections.abc import AsyncIterable, Awaitable, Callable, Mapping, Sequence
from sys import float_info
from typing import (
    Literal,
    NotRequired,
    Protocol,
    TypedDict,
    overload,
    runtime_checkable,
)
from weakref import WeakKeyDictionary

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai"
_auto_defaults: WeakKeyDictionary[BondRegistry, int] = WeakKeyDictionary()


class TextBlock(TypedDict):
    type: Literal["text"]
    text: str


class MediaBlock(TypedDict):
    type: Literal["image", "document", "audio", "video"]
    mediaType: str
    data: str
    filename: NotRequired[str]


class ToolUse(TypedDict):
    type: Literal["tool_use"]
    id: str
    name: str
    input: object
    signature: NotRequired[str]


class ToolResult(TypedDict):
    type: Literal["tool_result"]
    tool_use_id: str
    content: object


type ContentBlock = TextBlock | MediaBlock | ToolUse | ToolResult


class ChatMessage(TypedDict):
    role: Literal["user", "assistant", "system"]
    content: str | Sequence[ContentBlock]
    reasoning: NotRequired[str]


class ProviderResponseMeta(TypedDict, total=False):
    requestId: str
    responseId: str
    traceId: str
    model: str
    endpoint: str


class TokenUsage(TypedDict):
    inputTokens: int
    outputTokens: int
    reasoningOutputTokens: NotRequired[int]
    meteredOutputTokens: NotRequired[int]
    cacheCreationInputTokens: NotRequired[int]
    cacheReadInputTokens: NotRequired[int]
    webSearchRequests: NotRequired[int]
    speed: NotRequired[Literal["standard", "fast"]]


class TextEvent(TypedDict):
    type: Literal["text", "thinking"]
    content: str


class ToolStart(TypedDict):
    type: Literal["tool_use_start"]
    id: str
    name: str


class ToolInputDelta(TypedDict):
    type: Literal["tool_input_delta"]
    id: str
    chars: int
    text: NotRequired[str]


class UsageEvent(TypedDict):
    type: Literal["usage"]
    usage: TokenUsage


class DoneEvent(TypedDict):
    type: Literal["done"]
    usage: TokenUsage
    provider: NotRequired[ProviderResponseMeta]


class ErrorEvent(TypedDict):
    type: Literal["error"]
    message: str
    errorKey: NotRequired[str]


class KeepAliveEvent(TypedDict):
    type: Literal["keep_alive"]


type ChatEvent = (
    TextEvent
    | ToolUse
    | ToolStart
    | ToolInputDelta
    | UsageEvent
    | DoneEvent
    | ErrorEvent
    | KeepAliveEvent
)


class AiRateLimitEvent(TypedDict):
    provider: str
    model: str
    status: int
    attempt: int
    willRetry: bool
    retryInMs: int
    retryAfterSeconds: NotRequired[float]
    upstreamError: NotRequired[Mapping[str, str]]


class AiStreamStallEvent(TypedDict):
    provider: str
    model: str
    phase: Literal["before_content", "after_content"]
    stallMs: int
    attempt: int
    willRetry: bool
    streamedChars: int
    keepAlives: int


type AiRateLimitCallback = Callable[[AiRateLimitEvent], None]
type AiStreamStallCallback = Callable[[AiStreamStallEvent], None]
type JSONSchema = Mapping[str, object]


class AITool(TypedDict):
    name: str
    description: str
    parameters: JSONSchema
    execute: Callable[[object], Awaitable[object]]


class ServerTool(TypedDict):
    type: str
    name: str


class Thinking(TypedDict):
    type: Literal["enabled"]
    budgetTokens: int
    effort: NotRequired[str]


class ToolChoice(TypedDict):
    type: Literal["tool"]
    name: str


class CacheControl(TypedDict):
    type: Literal["ephemeral"]


class ChatParams(TypedDict):
    messages: Sequence[ChatMessage]
    tools: NotRequired[Sequence[AITool]]
    serverTools: NotRequired[Sequence[ServerTool | Mapping[str, object]]]
    system: NotRequired[str]
    stream: NotRequired[bool]
    maxTokens: NotRequired[int]
    temperature: NotRequired[float]
    model: NotRequired[str]
    thinking: NotRequired[Thinking]
    speed: NotRequired[Literal["standard", "fast"]]
    cacheControl: NotRequired[CacheControl]
    signal: NotRequired[Event]
    onProviderWait: NotRequired[AiRateLimitCallback]
    onProviderHttpError: NotRequired[Callable[[int, str], None]]
    toolChoice: NotRequired[Literal["auto", "required"] | ToolChoice]
    stop: NotRequired[Sequence[str]]
    endUserId: NotRequired[str]
    requestId: NotRequired[str]
    extraBody: NotRequired[Mapping[str, object]]


class AIConfig(TypedDict, total=False):
    defaultModel: str
    maxTokens: int
    temperature: float


class ImageInputSize(TypedDict):
    model: str
    mediaType: str


class KnownImageInputTokens(TypedDict):
    known: Literal[True]
    upperBoundTokens: float


class UnknownImageInputTokens(TypedDict):
    known: Literal[False]


type ImageInputTokenEstimate = KnownImageInputTokens | UnknownImageInputTokens


@runtime_checkable
class AIProvider(Protocol):
    @property
    def name(self) -> str: ...

    def chat(self, params: ChatParams) -> AsyncIterable[ChatEvent]: ...


def estimate_image_input_tokens(
    provider: AIProvider | None, image: ImageInputSize
) -> ImageInputTokenEstimate:
    estimator = getattr(provider, "estimate_image_input_tokens", None)
    result = estimator(image) if callable(estimator) else None
    if isinstance(result, Mapping) and result.get("known") is True:
        bound = result.get("upperBoundTokens")
        if (
            isinstance(bound, (int, float))
            and not isinstance(bound, bool)
            and 0 <= bound <= float_info.max
        ):
            return {"known": True, "upperBoundTokens": bound}
    return {"known": False}


class AI:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    @overload
    def set_provider(self, provider: AIProvider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: AIProvider, /) -> None: ...

    def set_provider(
        self, name_or_provider: str | AIProvider, provider: AIProvider | None = None, /
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named AI bond requires a provider")
            self.bonds.bond(BOND_TYPE, name_or_provider, provider)
            if not self.bonds.is_bonded(BOND_TYPE):
                self.bonds.bond(BOND_TYPE, provider)
                _auto_defaults[self.bonds] = id(provider)
        else:
            self.bonds.bond(BOND_TYPE, name_or_provider)
            _auto_defaults.pop(self.bonds, None)

    @staticmethod
    def _provider(value: object | None) -> AIProvider | None:
        if value is None:
            return None
        if isinstance(value, AIProvider):
            return value
        raise TypeError("The ai bond must implement AIProvider")

    def get_provider(self) -> AIProvider | None:
        default = self.bonds.get(BOND_TYPE)
        named = self.bonds.get_all(BOND_TYPE)
        if default is not None:
            if len(named) > 1 and _auto_defaults.get(self.bonds) == id(default):
                return None
            return self._provider(default)
        return self._provider(next(iter(named.values()))) if len(named) == 1 else None

    def get_provider_by_name(self, name: str) -> AIProvider | None:
        return self._provider(self.bonds.get(BOND_TYPE, name))

    def get_all_providers(self) -> dict[str, AIProvider]:
        return {
            name: provider
            for name, value in self.bonds.get_all(BOND_TYPE).items()
            if (provider := self._provider(value)) is not None
        }

    def has_provider(self, name: str | None = None) -> bool:
        return self.bonds.is_bonded(BOND_TYPE, name)

    def require_provider(self) -> AIProvider:
        provider = self.get_provider()
        if provider is not None:
            return provider
        if len(self.bonds.get_all(BOND_TYPE)) > 1:
            raise LookupError(
                "Multiple named AI providers are bonded. Select one by name or set a default."
            )
        raise LookupError("AI provider not configured. Bond an AI provider first.")
