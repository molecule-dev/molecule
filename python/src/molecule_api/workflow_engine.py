"""Run application-defined workflows against their registered actions and bonds."""

import asyncio
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from inspect import isawaitable
from typing import Literal, NotRequired, TypedDict, cast

from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.http_client import Http, HttpMethod, HttpRequestOptions, QueryValue
from molecule_api.workflow_conditions import (
    BLOCKED_KEYS,
    UNDEFINED,
    js_string,
    safe_evaluate_condition,
    safe_member,
)

type WorkflowStepType = Literal["condition", "action", "delay", "http", "ai_prompt"]
type ConditionEvaluator = Callable[[str, dict[str, object]], bool]
type WorkflowHandler = Callable[[dict[str, object]], object | Awaitable[object]]

_TEMPLATE = re.compile(r"\$\{\$\.([^}]+)\}")


class ConditionStep(TypedDict):
    type: Literal["condition"]
    expression: str


class ActionStep(TypedDict):
    type: Literal["action"]
    action: str
    params: NotRequired[Mapping[str, object]]
    output: NotRequired[str]


class DelayStep(TypedDict):
    type: Literal["delay"]
    ms: float


class AIPromptStep(TypedDict):
    type: Literal["ai_prompt"]
    prompt: str
    output: str


class HttpStep(TypedDict):
    type: Literal["http"]
    url: str
    method: NotRequired[HttpMethod]
    headers: NotRequired[Mapping[str, str]]
    params: NotRequired[Mapping[str, QueryValue]]
    body: NotRequired[object]
    output: NotRequired[str]


type WorkflowStep = ConditionStep | ActionStep | DelayStep | AIPromptStep | HttpStep


class WorkflowDefinition(TypedDict):
    trigger: str
    triggerInput: NotRequired[Mapping[str, object]]
    steps: Sequence[WorkflowStep]


class WorkflowTrace(TypedDict):
    index: int
    type: WorkflowStepType
    outcome: Literal["executed", "skipped", "errored"]
    error: NotRequired[str]


class WorkflowRun(TypedDict):
    ok: bool
    context: dict[str, object]
    trace: list[WorkflowTrace]


class EngineOptions(TypedDict):
    triggers: Mapping[str, WorkflowHandler]
    actions: Mapping[str, WorkflowHandler]
    conditionEvaluator: NotRequired[ConditionEvaluator]
    allowUnsafeConditionEval: NotRequired[bool]


def _render(value: object, context: dict[str, object]) -> object:
    if isinstance(value, str):

        def substitute(match: re.Match[str]) -> str:
            current: object = context
            for segment in match[1].split("."):
                if not isinstance(current, (dict, tuple, list)):
                    return ""
                current = safe_member(current, segment)
            return "" if current is None or current is UNDEFINED else js_string(current)

        return _TEMPLATE.sub(substitute, value)
    if isinstance(value, (tuple, list)):
        return [_render(item, context) for item in value]
    if isinstance(value, Mapping):
        return {key: _render(item, context) for key, item in value.items()}
    return value


def _write(context: dict[str, object], path: str, value: object) -> None:
    keys = path.split(".")
    if BLOCKED_KEYS.intersection(keys):
        raise ValueError("A workflow output path contains a reserved key")
    position = context
    for key in keys[:-1]:
        child = position.get(key)
        if not isinstance(child, dict):
            child = {}
            position[key] = child
        position = child
    position[keys[-1]] = value


async def _completed(value: object | Awaitable[object]) -> object:
    return await value if isawaitable(value) else value


class WorkflowEngine:
    def __init__(
        self, options: EngineOptions, *, bonds: BondRegistry | None = None
    ) -> None:
        self._triggers = dict(options["triggers"])
        self._actions = dict(options["actions"])
        evaluator = options.get("conditionEvaluator")
        if evaluator is None and options.get("allowUnsafeConditionEval"):
            raise ValueError(
                "A custom condition evaluator is required for arbitrary JavaScript expressions"
            )
        self._evaluate = evaluator or safe_evaluate_condition
        registry = bonds if bonds is not None else BondRegistry()
        self._models = AI(registry)
        self._http = Http(registry)

    async def execute(self, definition: WorkflowDefinition) -> WorkflowRun:
        trace: list[WorkflowTrace] = []
        trigger = self._triggers.get(definition["trigger"])
        if trigger is None:
            trace.append(
                {
                    "index": -1,
                    "type": "condition",
                    "outcome": "errored",
                    "error": f"Unknown trigger: {definition['trigger']}",
                }
            )
            return {"ok": False, "context": {}, "trace": trace}
        context = dict(definition.get("triggerInput", {}))
        try:
            seed = await _completed(trigger(context))
            if isinstance(seed, Mapping):
                context.update(seed)
        except Exception as error:  # noqa: BLE001 - the run reports trigger exceptions in its trace
            trace.append(
                {
                    "index": -1,
                    "type": "condition",
                    "outcome": "errored",
                    "error": str(error),
                }
            )
            return {"ok": False, "context": context, "trace": trace}

        for index, step in enumerate(definition["steps"]):
            try:
                if not await self._step(step, context):
                    trace.append(
                        {"index": index, "type": step["type"], "outcome": "skipped"}
                    )
                    break
                trace.append(
                    {"index": index, "type": step["type"], "outcome": "executed"}
                )
            except Exception as error:  # noqa: BLE001 - the run reports step exceptions in its trace
                trace.append(
                    {
                        "index": index,
                        "type": step["type"],
                        "outcome": "errored",
                        "error": str(error),
                    }
                )
                return {"ok": False, "context": context, "trace": trace}
        return {"ok": True, "context": context, "trace": trace}

    async def _step(self, step: WorkflowStep, context: dict[str, object]) -> bool:
        if step["type"] == "condition":
            return self._evaluate(step["expression"], context)
        if step["type"] == "delay":
            await asyncio.sleep(max(0, step["ms"]) / 1000)
        elif step["type"] == "action":
            action = self._actions.get(step["action"])
            if action is None:
                raise LookupError(f"Unknown action: {step['action']}")
            params = cast(dict[str, object], _render(step.get("params", {}), context))
            result = await _completed(action(params))
            if path := step.get("output"):
                _write(context, path, result)
        elif step["type"] == "http":
            await self._http_step(step, context)
        elif step["type"] == "ai_prompt":
            model = self._models.get_provider()
            if model is None:
                raise LookupError(
                    "No AI provider bonded. An ai_prompt step requires a default provider."
                )
            prompt = cast(str, _render(step["prompt"], context))
            answer = "".join(
                [
                    event["content"]
                    async for event in model.chat(
                        {"messages": [{"role": "user", "content": prompt}]}
                    )
                    if event["type"] == "text"
                ]
            )
            _write(context, step["output"], answer)
        else:
            raise ValueError(
                f"Unsupported step type: {cast(dict[str, object], step).get('type')}"
            )
        return True

    async def _http_step(self, step: HttpStep, context: dict[str, object]) -> None:
        url = cast(str, _render(step["url"], context))
        options: HttpRequestOptions = {"method": step.get("method", "GET")}
        if "headers" in step:
            options["headers"] = cast(
                Mapping[str, str], _render(step["headers"], context)
            )
        if "params" in step:
            options["params"] = cast(
                Mapping[str, QueryValue], _render(step["params"], context)
            )
        if "body" in step:
            options["body"] = _render(step["body"], context)
        result = await self._http.request(url, options)
        if path := step.get("output"):
            _write(
                context,
                path,
                {
                    "status": result["status"],
                    "statusText": result["statusText"],
                    "headers": result["headers"],
                    "data": result["data"],
                },
            )


def create_workflow_engine(
    options: EngineOptions, *, bonds: BondRegistry | None = None
) -> WorkflowEngine:
    return WorkflowEngine(options, bonds=bonds)
