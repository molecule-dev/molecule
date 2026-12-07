"""Verify both agent registries and conversational tool execution."""

import asyncio
from copy import deepcopy

import pytest

from molecule_api.agent_run import AgentRun
from molecule_api.ai import AI
from molecule_api.ai_agents import AIAgents
from molecule_api.bond import BondRegistry
from molecule_api.bonds.llm_agents import AgentRunError, LlmAgents


async def test_agent_runtime_namespaces_and_task_environment():
    registry = BondRegistry()
    agents = AgentRun(registry)
    assert not agents.has_provider()
    with pytest.raises(LookupError, match="not configured"):
        agents.require_provider()

    calls = []

    class Fixture:
        name = "fixture"

        async def run(self, spec, options):
            calls.append((spec["instructions"], tuple(options["env"])))
            return {"exitStatus": "completed", "patch": "", "logs": "fixture done"}

    provider = Fixture()
    agents.set_provider(provider)
    result = await agents.run(
        {
            "repoUrl": "https://example.test/sample.git",
            "instructions": "Check documentation",
        },
        {"env": {"TASK_LOCALE": "en"}},
    )
    assert calls == [("Check documentation", ("TASK_LOCALE",))]
    assert agents.get_provider() is provider and result["exitStatus"] == "completed"
    assert not AgentRun(BondRegistry()).has_provider()


def test_ai_agents_promoted_default_declines_ambiguity():
    registry = BondRegistry()
    agents = AIAgents(registry)
    first, second = LlmAgents(registry), LlmAgents(registry)
    agents.set_provider("first", first)
    assert agents.require_provider() is first
    agents.set_provider("second", second)
    assert not agents.has_provider()
    assert agents.has_provider("second")
    assert agents.get_all_providers() == {"first": first, "second": second}
    with pytest.raises(LookupError, match="Multiple"):
        agents.require_provider()
    agents.set_provider(second)
    assert (
        agents.require_provider() is second
        and agents.get_provider_by_name("first") is first
    )


async def test_llm_agents_retains_metering_tools_reasoning_and_tool_free_synthesis():
    seen, calls, events = [], [], []

    class Model:
        name = "fixture"

        async def chat(self, params):
            seen.append(deepcopy(params))
            if len(seen) == 1:
                yield {"type": "thinking", "content": "Retained reasoning"}
                yield {
                    "type": "tool_use",
                    "id": "one",
                    "name": "lookup",
                    "input": {"id": 2},
                }
                yield {"type": "tool_use", "id": "two", "name": "missing", "input": {}}
                yield {
                    "type": "done",
                    "usage": {
                        "inputTokens": 5,
                        "outputTokens": 2,
                        "cacheReadInputTokens": 4,
                    },
                }
            else:
                yield {"type": "usage", "usage": {"inputTokens": 7, "outputTokens": 1}}
                yield {"type": "text", "content": "Fixture answer"}

    async def lookup(argument):
        calls.append(argument)
        return "A😀C detail for the report"

    registry = BondRegistry()
    AI(registry).set_provider("fixture", Model())
    provider = LlmAgents(registry)
    result = await provider.run(
        {
            "task": "Summarize the fixture",
            "provider": "fixture",
            "tools": [
                {
                    "name": "lookup",
                    "description": "Read the fixture",
                    "parameters": {},
                    "execute": lookup,
                }
            ],
            "maxSteps": 1,
            "maxToolResultChars": 2,
            "finalSynthesisOnBudgetExhaustion": True,
            "onEvent": events.append,
            "model": "fixture-model",
            "maxTokens": 24,
        }
    )
    assert calls == [{"id": 2}]
    assert seen[0]["stream"] is True and seen[0]["maxTokens"] == 24
    assert "tools" in seen[0] and "tools" not in seen[1]
    assert seen[1]["messages"][1]["reasoning"] == "Retained reasoning"
    assert seen[1]["messages"][2]["content"][0]["content"].startswith(
        "A\n[Tool result truncated."
    )
    assert result["steps"][0]["toolCalls"][0]["result"] == "A😀C detail for the report"
    assert result["steps"][0]["toolCalls"][1]["isError"] is True
    assert result["usage"] == {
        "inputTokens": 12,
        "outputTokens": 3,
        "cacheReadInputTokens": 4,
    }
    assert result["output"] == "Fixture answer"
    assert [event["type"] for event in events][-2:] == ["usage", "text"]


async def test_llm_agents_errors_and_explicit_cancellation_preserve_partial_cost():
    registry = BondRegistry()
    signal = asyncio.Event()
    began = asyncio.Event()

    class FailingModel:
        name = "fixture"

        async def chat(self, _):
            yield {"type": "usage", "usage": {"inputTokens": 2, "outputTokens": 1}}
            yield {"type": "error", "message": "Provider failure"}

    class CancellableModel:
        name = "cancellable"

        async def chat(self, _):
            yield {"type": "usage", "usage": {"inputTokens": 1, "outputTokens": 0}}
            began.set()
            await asyncio.Future()

    agents = LlmAgents(registry)
    AI(registry).set_provider(FailingModel())
    with pytest.raises(AgentRunError, match="provider") as failed:
        await agents.run({"task": "Fixture"})
    assert failed.value.usage == {"inputTokens": 2, "outputTokens": 1}
    AI(registry).set_provider(CancellableModel())
    task = asyncio.create_task(agents.run({"task": "Fixture", "signal": signal}))
    await asyncio.wait_for(began.wait(), 2)
    signal.set()
    with pytest.raises(AgentRunError, match="cancelled") as cancelled:
        await asyncio.wait_for(task, 2)
    assert cancelled.value.usage == {"inputTokens": 1, "outputTokens": 0}
    with pytest.raises(ValueError, match="exactly one"):
        await agents.run({"task": "A", "messages": [{"role": "user", "content": "B"}]})
