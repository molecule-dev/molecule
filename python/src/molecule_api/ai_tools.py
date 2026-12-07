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
