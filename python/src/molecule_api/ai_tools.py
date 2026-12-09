"""Normalize AI tool inputs and compute bounded line-level edit summaries."""

import json
import re
from bisect import bisect_left
from collections import Counter
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any, NotRequired, TypedDict

from molecule_api.ai import AITool

_ALIASES = {
    "path": (
        "file",
        "filePath",
        "file_path",
        "filename",
        "file_name",
        "filepath",
        "target",
    ),
    "content": (
        "contents",
        "body",
        "text",
        "data",
        "source",
        "markdown",
        "fileContent",
        "file_content",
    ),
    "pattern": ("query", "regex", "search", "searchPattern", "search_pattern", "text"),
    "old_path": (
        "from",
        "src",
        "source",
        "sourcePath",
        "source_path",
        "oldPath",
        "old",
    ),
    "new_path": (
        "to",
        "dest",
        "destination",
        "destinationPath",
        "destination_path",
        "newPath",
        "new",
    ),
    "name": ("skill", "skillName", "skill_name", "title", "planName", "plan_name"),
    "cwd": ("dir", "directory", "workdir", "workingDirectory", "working_directory"),
    "include": ("glob", "filePattern", "file_pattern"),
    "command": ("cmd", "shell", "script", "bash", "commandLine", "command_line", "run"),
}
_MAX_DIFF_CELLS = 1 << 22


class ToolInputError(ValueError):
    """An actionable error raised by an AI tool implementation."""


class ToolProperty(TypedDict, total=False):
    type: str
    description: str


class ToolParameters(TypedDict, total=False):
    type: str
    properties: Mapping[str, ToolProperty]
    required: Sequence[str]


class NormalizableSchema(TypedDict):
    name: str
    parameters: NotRequired[ToolParameters]


class NormalizedInput(TypedDict):
    input: dict[str, Any]
    missing: list[str]
    aliased: list[str]


class DeferredToolCatalog:
    """Offer initial tools and load additional permitted schemas by name."""

    def __init__(
        self,
        available: Callable[[], Sequence[AITool]],
        initial_names: Sequence[str],
        *,
        loaded_names: Sequence[str] = (),
        on_load: Callable[[list[str]], None] | None = None,
    ) -> None:
        self._available = available
        self._initial = frozenset(initial_names)
        self._loaded = dict.fromkeys(loaded_names)
        self._on_load = on_load

    def _tools(self) -> list[AITool]:
        return [tool for tool in self._available() if tool["name"] != "load_tools"]

    @property
    def loader(self) -> AITool:
        descriptions = [
            tool["name"]
            + ": "
            + re.split(r"\n|(?<=[.!?])\s", tool["description"], maxsplit=1)[0][:160]
            for tool in self._tools()
            if tool["name"] not in self._initial
        ]
        return {
            "name": "load_tools",
            "description": (
                "Load additional tools by exact name before calling them. Loading only exposes their "
                "schemas; it does not run them. They remain available for later requests. Other tools: "
                + "; ".join(descriptions)
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "names": {
                        "type": "array",
                        "items": {"type": "string"},
                        "minItems": 1,
                        "description": 'Exact tool names to load together, for example ["git_push", "git_pull"].',
                    },
                },
                "required": ["names"],
            },
            "execute": self._load,
        }

    async def _load(self, input: object) -> dict[str, object]:
        names = input.get("names") if isinstance(input, Mapping) else None
        if (
            not isinstance(names, list)
            or not names
            or any(not isinstance(name, str) for name in names)
        ):
            return {
                "error": "names must be a nonempty array of exact tool names. Nothing was loaded."
            }
        permitted = {tool["name"] for tool in self._tools()}
        refused = [name for name in names if name not in permitted]
        if refused:
            return {
                "error": f"Tools unavailable in the current mode: {', '.join(refused)}. Nothing was loaded."
            }
        self._loaded.update(dict.fromkeys(names))
        if self._on_load:
            self._on_load(list(self._loaded))
        return {
            "loaded": list(dict.fromkeys(names)),
            "message": "Schemas loaded. Call these tools with their declared arguments.",
        }

    def select(self) -> list[AITool]:
        tools = self._tools()
        by_name = {tool["name"]: tool for tool in tools}
        return [
            *(tool for tool in tools if tool["name"] in self._initial),
            self.loader,
            *(
                by_name[name]
                for name in self._loaded
                if name in by_name and name not in self._initial
            ),
        ]


def create_deferred_tool_catalog(
    available: Callable[[], Sequence[AITool]],
    initial_names: Sequence[str],
    *,
    loaded_names: Sequence[str] = (),
    on_load: Callable[[list[str]], None] | None = None,
) -> DeferredToolCatalog:
    return DeferredToolCatalog(
        available, initial_names, loaded_names=loaded_names, on_load=on_load
    )


class LineDiff(TypedDict):
    added: int
    removed: int


def _aliases(key: str) -> list[str]:
    camel = re.sub(r"_([a-z])", lambda match: match[1].upper(), key)
    snake = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower()
    return [value for value in (camel, snake, *_ALIASES.get(key, ())) if value != key]


def normalize_tool_input(schema: NormalizableSchema, raw: object) -> NormalizedInput:
    arguments = dict(raw) if isinstance(raw, Mapping) else {}
    parameters = schema.get("parameters", {})
    properties = parameters.get("properties", {})
    aliased = []
    for key, property_schema in properties.items():
        value = arguments.get(key)
        if value is None:
            for alias in _aliases(key):
                if alias not in properties and arguments.get(alias) is not None:
                    arguments[key] = value = arguments[alias]
                    aliased.append(f"{alias}→{key}")
                    break
        if property_schema.get("type") == "string":
            if isinstance(value, bool):
                arguments[key] = "true" if value else "false"
            elif isinstance(value, (int, float)):
                if isinstance(value, float) and value.is_integer():
                    value = int(value)
                arguments[key] = str(value)
    missing = []
    for key in parameters.get("required", ()):
        value = arguments.get(key)
        if value is None or (
            isinstance(value, str) and not value.strip() and key != "content"
        ):
            missing.append(key)
    return {"input": arguments, "missing": missing, "aliased": aliased}


def missing_param_error(
    schema: NormalizableSchema, arguments: Mapping[str, object], missing: Sequence[str]
) -> str:
    parameters = schema.get("parameters", {})
    properties = parameters.get("properties", {})
    example = {
        key: f"<{properties.get(key, {}).get('type', 'value')}>"
        for key in parameters.get("required", ())
    }
    names = ", ".join(json.dumps(key, ensure_ascii=False) for key in missing)
    sent = (
        f"You sent: {', '.join(arguments)}." if arguments else "You sent no parameters."
    )
    message = "the parameter" if len(missing) == 1 else "the parameters"
    call = json.dumps(example, ensure_ascii=False, separators=(",", ":"))
    return f"{schema['name']} needs {message} {names}. {sent} Call it as {call}."


def guard_tool_execute(
    schema: NormalizableSchema,
    execute: Callable[[dict[str, Any]], Awaitable[object]],
    *,
    redact_error: Callable[[str], str] | None = None,
) -> Callable[[object], Awaitable[object]]:
    async def guarded(raw: object) -> object:
        normalized = normalize_tool_input(schema, raw)
        arguments = normalized["input"]
        missing = normalized["missing"]
        try:
            return await execute(arguments)
        except ToolInputError as error:
            message = redact_error(str(error)) if redact_error else "Invalid tool input"
            return {"error": message}
        except Exception as error:  # noqa: BLE001 - user-supplied callbacks must not leak raw errors
            if missing:
                return {"error": missing_param_error(schema, arguments, missing)}
            message = (
                redact_error(str(error)) if redact_error else "Tool execution failed"
            )
            return {"error": f"{schema['name']} failed: {message}"}

    return guarded


def guard_ai_tool(
    tool: AITool, *, redact_error: Callable[[str], str] | None = None
) -> AITool:
    from typing import cast

    schema: NormalizableSchema = {
        "name": tool["name"],
        "parameters": cast(ToolParameters, tool["parameters"]),
    }
    return {
        **tool,
        "execute": guard_tool_execute(
            schema, tool["execute"], redact_error=redact_error
        ),
    }


def _ordered_common_lines(before: Sequence[str], after: Sequence[str]) -> int:
    counts = Counter(before)
    unique = {line: i for i, line in enumerate(before) if counts[line] == 1}
    tails: list[int] = []
    for line in after:
        position = unique.get(line)
        if position is None:
            continue
        index = bisect_left(tails, position)
        if index == len(tails):
            tails.append(position)
        else:
            tails[index] = position
    return len(tails)


def _lcs_length(before: Sequence[str], after: Sequence[str]) -> int:
    if not before or not after:
        return 0
    if len(before) * len(after) > _MAX_DIFF_CELLS:
        return _ordered_common_lines(before, after)
    if len(after) > len(before):
        before, after = after, before
    previous = [0] * (len(after) + 1)
    current = previous.copy()
    for old in before:
        for j, new in enumerate(after, 1):
            current[j] = (
                previous[j - 1] + 1 if old == new else max(previous[j], current[j - 1])
            )
        previous, current = current, previous
    return previous[-1]


def diff_line_count(before: Sequence[str], after: Sequence[str]) -> LineDiff:
    shared = min(len(before), len(after))
    prefix = suffix = 0
    while prefix < shared and before[prefix] == after[prefix]:
        prefix += 1
    while suffix < shared - prefix and before[-suffix - 1] == after[-suffix - 1]:
        suffix += 1
    common = (
        prefix
        + suffix
        + _lcs_length(
            before[prefix : len(before) - suffix],
            after[prefix : len(after) - suffix],
        )
    )
    return {"added": len(after) - common, "removed": len(before) - common}
