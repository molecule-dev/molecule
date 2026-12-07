"""Read Codex CLI JSONL rollouts and Markdown conversation exports."""

import json
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal

from molecule_api.agent_transcript import (
    AgentFileWrite,
    AgentSession,
    AgentTurn,
    TranscriptInput,
)

_PATCH = re.compile(r"\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch")
_QUOTED = re.compile(r'"(?:[^"\\]|\\.)*"', re.DOTALL)
_PATCH_FILE = re.compile(r"^\*\*\* (Add|Update) File: (.+)$")
_INJECTED = re.compile(
    r"^\s*<([a-z_][a-z0-9_]*)\b[^>]*>[\s\S]*</\1>\s*$", re.IGNORECASE
)
_TITLE = re.compile(r"^# Codex conversation\s*$")
_ROLE = re.compile(r"^## (User|Assistant|Activity)\s*$")
_SPEAKER = re.compile(r"^## (User|Assistant)\s*$", re.MULTILINE)
_ACTIVITY_FILE = re.compile(r"^(Add|Update(?: \{[^}]*\})?): (.+)$")
_ACTIVITY_OTHER = re.compile(r"^(Delete(?: \{[^}]*\})?: |file changes: )")


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _record(line: str) -> Mapping[str, object]:
    try:
        return _object(json.loads(line))
    except (ValueError, RecursionError):
        return {}


def _content(value: object) -> Iterable[Mapping[str, object]]:
    if isinstance(value, Sequence) and not isinstance(value, str):
        yield from map(_object, value)


@dataclass
class _Write:
    path: str
    kind: Literal["create", "edit"]
    lines: list[str] = field(default_factory=list)

    def file(self) -> AgentFileWrite:
        return {
            "path": self.path,
            "kind": self.kind,
            "text": "\n".join(self.lines),
            "complete": True,
        }


def find_patches(input_text: str) -> list[str]:
    patches = []
    for match in _QUOTED.finditer(input_text):
        literal = match[0]
        if "*** Begin Patch" not in literal:
            continue
        try:
            text = json.loads(literal)
        except (ValueError, RecursionError):
            continue
        if isinstance(text, str):
            patches.extend(_PATCH.findall(text))
    return patches or _PATCH.findall(input_text)


def writes_of_patch(
    patch: str, *, include_move_lines: bool = True
) -> list[AgentFileWrite]:
    writes: list[_Write] = []
    current = None
    for line in patch.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if match := _PATCH_FILE.match(line):
            current = _Write(
                match[2].strip(), "create" if match[1] == "Add" else "edit"
            )
            writes.append(current)
        elif line.startswith("***"):
            if not include_move_lines or not line.startswith("*** Move to:"):
                current = None
        elif current is not None and line.startswith("+"):
            current.lines.append(line[1:])
    return [write.file() for write in writes]


def looks_like_rollout(text: str) -> bool:
    first = next((line for line in text.split("\n") if line.strip()), "")
    return (
        first.lstrip().startswith("{") and _record(first).get("type") == "session_meta"
    )


def read_rollout(text: str) -> AgentSession:
    turns: list[AgentTurn] = []
    session: AgentSession = {"format": "codex", "harness": "Codex CLI", "turns": turns}
    model = None
    models: set[str] = set()
    current: AgentTurn | None = None

    def assistant(timestamp: str | None) -> AgentTurn:
        nonlocal current
        if current is None:
            current = {"role": "assistant", "text": "", "files": []}
            if timestamp:
                current["timestamp"] = timestamp
            if model:
                current["model"] = model
            turns.append(current)
        return current

    for line in text.split("\n"):
        if not line.lstrip().startswith("{"):
            continue
        record = _record(line)
        kind = record.get("type")
        timestamp = _text(record.get("timestamp"))
        payload = _object(record.get("payload"))
        if kind == "session_meta":
            if version := _text(payload.get("cli_version")):
                session["harnessVersion"] = version
            if start := _text(payload.get("timestamp")) or timestamp:
                session["startedAt"] = start
        elif kind == "turn_context":
            if context_model := _text(payload.get("model")):
                model = context_model
                models.add(model)
        elif kind == "response_item":
            payload_type = _text(payload.get("type")) or ""
            role = payload.get("role")
            if payload_type == "message" and role == "user":
                typed = [
                    value.strip()
                    for item in _content(payload.get("content"))
                    if item.get("type") == "input_text"
                    and (value := _text(item.get("text")))
                    and not _INJECTED.fullmatch(value)
                ]
                if typed:
                    current = None
                    user: AgentTurn = {
                        "role": "user",
                        "text": "\n\n".join(typed),
                        "files": [],
                    }
                    if timestamp:
                        user["timestamp"] = timestamp
                    turns.append(user)
            elif payload_type == "message" and role == "assistant":
                said = [
                    value.strip()
                    for item in _content(payload.get("content"))
                    if item.get("type") == "output_text"
                    and (value := _text(item.get("text")))
                    and value.strip()
                ]
                if said:
                    author = assistant(timestamp)
                    author["text"] = "\n\n".join(
                        part for part in (author["text"], *said) if part
                    )
            elif payload_type.endswith("call"):
                arguments = (
                    _text(payload.get("input")) or _text(payload.get("arguments")) or ""
                )
                writes = [
                    written
                    for patch in find_patches(arguments)
                    for written in writes_of_patch(patch)
                ]
                if writes:
                    assistant(timestamp)["files"].extend(writes)
    if len(models) == 1:
        session["model"] = next(iter(models))
    return session


def looks_like_markdown_export(text: str) -> bool:
    first = next((line for line in text.split("\n") if line.strip()), "")
    return bool(_TITLE.fullmatch(first) and _SPEAKER.search(text))


def _activity_writes(body: Iterable[str]) -> list[AgentFileWrite]:
    writes: list[_Write] = []
    current = None
    for raw in body:
        line = raw.removeprefix("    ")
        if match := _ACTIVITY_FILE.match(line):
            current = _Write(
                match[2].strip(), "create" if match[1] == "Add" else "edit"
            )
            writes.append(current)
        elif _ACTIVITY_OTHER.match(line):
            current = None
        elif current is not None and current.kind == "create":
            current.lines.append(line.rstrip())
        elif (
            current is not None and line.startswith("+") and not line.startswith("+++")
        ):
            current.lines.append(line[1:].rstrip())
    for write in writes:
        while write.lines and not write.lines[-1]:
            write.lines.pop()
    return [write.file() for write in writes]


def read_markdown_export(text: str) -> AgentSession:
    sections: list[tuple[str, list[str]]] = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if match := _ROLE.fullmatch(line):
            sections.append((match[1], []))
        elif sections:
            sections[-1][1].append(line)
    turns: list[AgentTurn] = []
    assistant: AgentTurn | None = None
    for type_of_turn, lines in sections:
        body = "\n".join(lines).strip()
        if type_of_turn == "User":
            if body:
                turns.append({"role": "user", "text": body, "files": []})
            assistant = None
            continue
        if assistant is None:
            assistant = {"role": "assistant", "text": "", "files": []}
            turns.append(assistant)
        if type_of_turn == "Activity":
            assistant["files"].extend(_activity_writes(lines))
        elif body:
            assistant["text"] = "\n\n".join(
                part for part in (assistant["text"], body) if part
            )
    return {
        "format": "codex",
        "harness": "Codex CLI",
        "turns": [turn for turn in turns if turn["text"] or turn["files"]],
    }


class CodexTranscript:
    format = "codex"
    label = "Codex CLI"

    def detect(self, transcript: TranscriptInput) -> bool:
        text = transcript["text"]
        return looks_like_rollout(text) or looks_like_markdown_export(text)

    def read(self, transcript: TranscriptInput) -> AgentSession:
        text = transcript["text"]
        if looks_like_rollout(text):
            return read_rollout(text)
        if looks_like_markdown_export(text):
            return read_markdown_export(text)
        raise ValueError(
            "Expected a Codex CLI JSONL rollout or Markdown conversation export."
        )
