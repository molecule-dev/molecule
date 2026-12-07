"""Run bounded model turns with explicitly supplied application callbacks."""

import asyncio
import json
from collections.abc import Callable, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from math import floor, isfinite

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
    reasoning: str = ""
    tools: list[ToolUse] = field(default_factory=list)


async def _turn(
    provider: AIProvider,
    request: ChatParams,
    usage: TokenUsage,
    notify: Callable[[ChatEvent], None] | None,
) -> _Turn:
    result = _Turn()
    error = False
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
                result.reasoning += event["content"]
            elif event["type"] == "tool_use":
                result.tools.append(event)
            elif event["type"] == "error":
                error = True
    finally:
        if not terminal and snapshot is not None:
            _add_usage(usage, snapshot)
    if error:
        raise RuntimeError("AI provider returned an error during the agent run")
    return result


def _tool_content(value: object, limit: int | None) -> str:
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError, RecursionError):
            text = str(value)
    if limit is not None:
        encoded = text.encode("utf-16-le", errors="surrogatepass")
        if len(encoded) > limit * 2:
            shortened = encoded[: limit * 2].decode("utf-16-le", errors="ignore")
            return (
                shortened + "\n[Tool result truncated. Try a narrower range or scope.]"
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
            raise LookupError(f"AI provider {name!r} is not bonded")
        return provider

    async def run(self, input: AgentRunInput) -> AgentRunResult:
        task, history = input.get("task"), input.get("messages")
        if bool(task) == bool(history):
            raise ValueError("An agent run requires exactly one of task or messages")
        messages: list[ChatMessage] = (
            list(history) if history else [{"role": "user", "content": task or ""}]
        )
        raw_limit = input.get("maxToolResultChars")
        if raw_limit is not None and (
            isinstance(raw_limit, bool) or not isfinite(raw_limit) or raw_limit < 1
        ):
            raise ValueError(
                "maxToolResultChars must be a finite number of at least one"
            )
        limit = floor(raw_limit) if raw_limit is not None else None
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
        allowed = {tool["name"]: tool for tool in input.get("tools", [])}

        async def model_turn(
            enabled: bool, trailing: Sequence[ChatMessage] = ()
        ) -> _Turn:
            request: ChatParams = {**base, "messages": [*messages, *trailing]}
            if enabled and "tools" in input:
                request["tools"] = input["tools"]

            async def invoke() -> _Turn:
                return await _turn(provider, request, usage, input.get("onEvent"))

            return await with_signal(invoke, signal)

        try:
            for _ in range(input.get("maxSteps", 10)):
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
                if turn.reasoning:
                    assistant["reasoning"] = turn.reasoning
                messages.append(assistant)
                records: list[AgentToolCall] = []
                replies: list[ContentBlock] = []
                for use in turn.tools:
                    if signal is not None and signal.is_set():
                        raise asyncio.CancelledError
                    name, identifier = use["name"], use["id"]
                    callback = allowed.get(name)
                    is_error = callback is None
                    if callback is None:
                        value: object = f"Error: unknown tool {name!r}."
                    else:

                        async def execute(
                            tool=callback, argument=use["input"]
                        ) -> object:
                            return await tool["execute"](argument)

                        try:
                            value = await with_signal(execute, signal)
                        except Exception:  # noqa: BLE001 - a callback failure is a tool result
                            is_error = True
                            value = f"Error: tool {name!r} failed."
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
                            "content": _tool_content(value, limit),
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
                            "content": "The tool budget is exhausted. Answer now using the information already gathered.",
                        }
                    ],
                )
                if final.tools:
                    raise RuntimeError("The final synthesis turn requested a tool")
                if not final.text.strip():
                    if final.reasoning.strip():
                        raise RuntimeError(
                            "The final synthesis turn returned reasoning without an answer"
                        )
                    raise RuntimeError("The final synthesis turn returned no answer")
                last_text = final.text
            return {
                "output": last_text
                or "Agent stopped: step budget exhausted before a final answer.",
                "steps": steps,
                "usage": usage,
            }
        except asyncio.CancelledError:
            if signal is None or not signal.is_set():
                raise
            raise AgentRunError("Agent run cancelled", usage, steps) from None
        except Exception as error:
            message = (
                str(error) if isinstance(error, RuntimeError) else "Agent run failed"
            )
            raise AgentRunError(message, usage, steps) from error
