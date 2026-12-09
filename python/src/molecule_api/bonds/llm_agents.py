"""Run bounded model turns with explicitly supplied application callbacks."""

import asyncio
from collections.abc import Callable, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from math import ceil, floor, isfinite

from molecule_api.ai import (
    AI,
    AIProvider,
    ChatEvent,
    ChatMessage,
    ChatParams,
    ContentBlock,
    TokenUsage,
    ToolUse,
)
from molecule_api.ai_agents import (
    AgentRunInput,
    AgentRunResult,
    AgentStep,
    AgentToolCall,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.systemone_decisions import with_signal
from molecule_api.i18n import I18n
from molecule_api.js_values import js_json_stringify, js_string

_SYNTHESIS = (
    "The step budget is exhausted and no further tool calls are allowed. Do not request more tools. "
    "Answer now, using only the evidence already gathered in this conversation, "
    "and briefly state anything you had to leave unchecked."
)
_ABORTED = "Agent run aborted before tool execution completed."


def _add_usage(total: TokenUsage, value: TokenUsage) -> None:
    total["inputTokens"] += value.get("inputTokens", 0)
    total["outputTokens"] += value.get("outputTokens", 0)
    for field_name in ("cacheCreationInputTokens", "cacheReadInputTokens"):
        if field_name in value:
            total[field_name] = total.get(field_name, 0) + value[field_name]


class AgentRunError(RuntimeError):
    def __init__(self, message: str, usage: TokenUsage, steps: list[AgentStep]) -> None:
        super().__init__(message)
        self.usage = deepcopy(usage)
        self.steps = deepcopy(steps)


@dataclass
class _Turn:
    text: str = ""
    reasoning: str | None = None
    tools: list[ToolUse] = field(default_factory=list)
    error_message: str | None = None


async def _turn(
    provider: AIProvider,
    request: ChatParams,
    usage: TokenUsage,
    notify: Callable[[ChatEvent], None] | None,
) -> _Turn:
    result = _Turn()
    terminal = False
    snapshot = None
    try:
        async for event in provider.chat(request):
            if event["type"] == "usage":
                snapshot = event["usage"]
            elif event["type"] == "done":
                terminal = True
                _add_usage(usage, event["usage"])
            if notify is not None:
                notify(event)
            if event["type"] == "text":
                result.text += event["content"]
            elif event["type"] == "thinking":
                result.reasoning = (result.reasoning or "") + event["content"]
            elif event["type"] == "tool_use":
                result.tools.append(
                    {
                        "type": "tool_use",
                        "id": event["id"],
                        "name": event["name"],
                        "input": event["input"],
                    }
                )
            elif event["type"] == "error" and result.error_message is None:
                result.error_message = event["message"]
    finally:
        if not terminal and snapshot is not None:
            _add_usage(usage, snapshot)
    return result


def _tool_content(value: object, limit: int | None, i18n: I18n) -> str:
    if isinstance(value, str):
        text = value
    else:
        try:
            text = js_json_stringify(value)
        except (TypeError, ValueError, RecursionError):
            text = js_string(value) if not isinstance(value, list) else str(value)
    if limit is not None:
        encoded = text.encode("utf-16-le", errors="surrogatepass")
        if len(encoded) > limit * 2:
            boundary = limit * 2
            if (
                0xD800
                <= int.from_bytes(encoded[boundary - 2 : boundary], "little")
                <= 0xDBFF
            ):
                boundary -= 2
            shortened = encoded[:boundary].decode("utf-16-le", errors="surrogatepass")
            return shortened + i18n.translate(
                "ai-agents.toolResultTruncated",
                {"shown": boundary // 2, "total": len(encoded) // 2},
                default=(
                    "\n\n[Truncated: {{shown}} of {{total}} characters shown. "
                    "The complete result is retained outside this conversation; call the tool again with "
                    "a narrower range or smaller scope to read the rest.]"
                ),
            )
    return text


class LlmAgents:
    name = "llm"

    def __init__(self, bonds: BondRegistry | None = None) -> None:
        self._bonds = bonds

    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _provider(self, name: str | None) -> AIProvider:
        if self._bonds is None:
            raise LookupError("AI agents require an application AI bond")
        ai = AI(self._bonds)
        if not name:
            return ai.require_provider()
        provider = ai.get_provider_by_name(name)
        if provider is None:
            raise LookupError(
                I18n(self._bonds).translate(
                    "ai-agents.error.aiProviderNotFound",
                    {"name": name},
                    default='AI provider "{{name}}" is not bonded.',
                )
            )
        return provider

    async def run(self, input: AgentRunInput) -> AgentRunResult:
        task, history = input.get("task"), input.get("messages")
        i18n = I18n(self._bonds if self._bonds is not None else BondRegistry())
        if not (task or history):
            raise ValueError(
                i18n.translate(
                    "ai-agents.error.noTaskOrMessages",
                    default="AgentRunInput requires a `task` string or a non-empty `messages` array.",
                )
            )
        if task and history:
            raise ValueError(
                i18n.translate(
                    "ai-agents.error.bothTaskAndMessages",
                    default=(
                        "AgentRunInput accepts either `task` or `messages`, not both. Put the task in the "
                        "`messages` history (as the last user message) or drop one of the two."
                    ),
                )
            )
        messages: list[ChatMessage] = (
            list(history) if history else [{"role": "user", "content": task or ""}]
        )
        raw_limit = input.get("maxToolResultChars")
        if raw_limit is not None and (
            isinstance(raw_limit, bool) or not isfinite(raw_limit) or raw_limit < 1
        ):
            raise ValueError(
                i18n.translate(
                    "ai-agents.error.invalidMaxToolResultChars",
                    {"value": js_string(raw_limit)},
                    default=(
                        "`maxToolResultChars` must be a finite number of at least 1 character "
                        "(received {{value}}; fractional values are floored)."
                    ),
                )
            )
        limit = floor(raw_limit) if raw_limit is not None else None
        max_steps = input.get("maxSteps", 10)
        if not isfinite(max_steps):
            raise ValueError("maxSteps must be finite")
        steps: list[AgentStep] = []
        usage: TokenUsage = {"inputTokens": 0, "outputTokens": 0}
        last_text = ""
        provider = self._provider(input.get("provider"))
        signal = input.get("signal")
        base: ChatParams = {
            "messages": messages,
            "stream": input.get("stream") is not False,
        }
        for field_name in (
            "system",
            "model",
            "maxTokens",
            "temperature",
            "thinking",
            "cacheControl",
            "signal",
        ):
            if field_name in input:
                base[field_name] = input[field_name]
        tools = input.get("tools", ())

        async def model_turn(
            enabled: bool, trailing: Sequence[ChatMessage] = ()
        ) -> _Turn:
            request: ChatParams = {**base, "messages": [*messages, *trailing]}
            if enabled and "tools" in input:
                request["tools"] = input["tools"]

            async def invoke() -> _Turn:
                turn = await _turn(provider, request, usage, input.get("onEvent"))
                if turn.error_message is not None:
                    raise RuntimeError(
                        i18n.translate(
                            "ai-agents.error.providerError",
                            {"message": turn.error_message},
                            default="AI provider error during agent run: {{message}}",
                        )
                    )
                return turn

            return await with_signal(invoke, signal)

        try:
            for _ in range(ceil(max_steps)):
                turn = await model_turn(True)
                if turn.text:
                    last_text = turn.text
                if not turn.tools:
                    return {"output": turn.text, "steps": steps, "usage": usage}
                content: list[ContentBlock] = []
                if turn.text:
                    content.append({"type": "text", "text": turn.text})
                content.extend(turn.tools)
                assistant: ChatMessage = {"role": "assistant", "content": content}
                if turn.reasoning is not None:
                    assistant["reasoning"] = turn.reasoning
                messages.append(assistant)
                records: list[AgentToolCall] = []
                replies: list[ContentBlock] = []
                for use in turn.tools:
                    if signal is not None and signal.is_set():
                        raise asyncio.CancelledError
                    name, identifier = use["name"], use["id"]
                    callback = next(
                        (tool for tool in tools if tool["name"] == name), None
                    )
                    is_error = callback is None
                    if callback is None:
                        value: object = f'Error: unknown tool "{name}".'
                    else:

                        async def execute(
                            tool=callback, argument=use["input"]
                        ) -> object:
                            return await tool["execute"](argument)

                        try:
                            value = await with_signal(execute, signal)
                        except Exception as error:  # noqa: BLE001 - a callback failure is a tool result
                            is_error = True
                            value = f"Error: {error}"
                    records.append(
                        {
                            "id": identifier,
                            "name": name,
                            "input": use["input"],
                            "result": value,
                            "isError": is_error,
                        }
                    )
                    replies.append(
                        {
                            "type": "tool_result",
                            "tool_use_id": identifier,
                            "content": _tool_content(value, limit, i18n),
                        }
                    )
                messages.append({"role": "user", "content": replies})
                step: AgentStep = {"toolCalls": records}
                if turn.text:
                    step["text"] = turn.text
                steps.append(step)
            if input.get("finalSynthesisOnBudgetExhaustion") is True:
                final = await model_turn(
                    False,
                    [
                        {
                            "role": "user",
                            "content": i18n.translate(
                                "ai-agents.finalSynthesisInstruction",
                                default=_SYNTHESIS,
                            ),
                        }
                    ],
                )
                if final.tools:
                    raise RuntimeError(
                        i18n.translate(
                            "ai-agents.error.finalSynthesisToolRequest",
                            default=(
                                "Agent step budget exhausted and the final synthesis turn requested another tool "
                                "instead of answering; no further tool calls are allowed."
                            ),
                        )
                    )
                if not final.text.strip():
                    if final.reasoning and final.reasoning.strip():
                        raise RuntimeError(
                            i18n.translate(
                                "ai-agents.error.finalSynthesisEmptyReasoningOnly",
                                default=(
                                    "Agent step budget exhausted and the final synthesis turn returned only reasoning "
                                    "text and no answer."
                                ),
                            )
                        )
                    raise RuntimeError(
                        i18n.translate(
                            "ai-agents.error.finalSynthesisEmpty",
                            default="Agent step budget exhausted and the final synthesis turn produced no answer.",
                        )
                    )
                last_text = final.text
            return {
                "output": last_text
                or i18n.translate(
                    "ai-agents.stepBudgetExhausted",
                    default="Agent stopped: step budget exhausted before a final answer.",
                ),
                "steps": steps,
                "usage": usage,
            }
        except asyncio.CancelledError:
            if signal is None or not signal.is_set():
                raise
            raise AgentRunError(
                i18n.translate("ai-agents.error.aborted", default=_ABORTED),
                usage,
                steps,
            ) from None
        except Exception as error:
            raise AgentRunError(str(error), usage, steps) from error
