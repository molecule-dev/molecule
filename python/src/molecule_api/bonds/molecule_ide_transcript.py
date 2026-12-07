"""Read stored Molecule IDE conversations and their recorded file edits."""

import json
import re
from collections.abc import Mapping
from typing import TypedDict

from molecule_api.agent_transcript import (
    AgentFileWrite,
    AgentSession,
    AgentTurn,
    TranscriptInput,
)

_PLATFORM_MESSAGE = re.compile(r"\s*\[(?:auto-continue|project-context)\]")
_ELIDED = re.compile(r"\[elided [0-9]+ chars; the file is on disk\]")


class _Conversation(TypedDict):
    messages: list[Mapping[str, object]]
    createdAt: str | None


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, dict) else {}


def _string(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _tool_calls(message: Mapping[str, object]) -> list[Mapping[str, object]]:
    calls = message.get("toolCalls")
    return (
        [call for call in calls if isinstance(call, dict)]
        if isinstance(calls, list)
        else []
    )


def _parse(text: str) -> _Conversation | None:
    if not text.lstrip().startswith(("{", "[")):
        return None
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return None
    conversation = {"messages": data} if isinstance(data, list) else _object(data)
    messages = conversation.get("messages")
    if (
        not isinstance(messages, list)
        or not messages
        or not all(
            isinstance(message, dict) and isinstance(message.get("role"), str)
            for message in messages
        )
    ):
        return None

    if (
        "projectId" not in conversation
        and "aiContext" not in conversation
        and not any(
            isinstance(message.get("blocks"), list)
            or any(
                call.get("name") and isinstance(call.get("input"), dict)
                for call in _tool_calls(message)
            )
            for message in messages
        )
    ):
        return None
    return {"messages": messages, "createdAt": _string(conversation.get("createdAt"))}


def looks_like_conversation(text: str) -> bool:
    return _parse(text) is not None


def _writes(call: Mapping[str, object]) -> list[AgentFileWrite]:
    data = _object(call.get("input"))
    path = _string(data.get("path"))
    if not path:
        return []
    if call.get("name") == "write_file" and isinstance(
        content := data.get("content"), str
    ):
        elided = _ELIDED.fullmatch(content) is not None
        return [
            {
                "path": path,
                "kind": "create",
                "text": "" if elided else content,
                "complete": not elided,
            }
        ]
    if call.get("name") == "edit_file":
        replacements = data.get("replacements")
        edits = replacements if isinstance(replacements, list) else [data]
        return [
            {"path": path, "kind": "edit", "text": text, "complete": True}
            for edit in edits
            if isinstance(text := _object(edit).get("new_string"), str)
        ]
    return []


def read_conversation(text: str) -> AgentSession:
    """Normalize messages, with hidden platform prompts and system cards omitted."""
    conversation = _parse(text)
    if conversation is None:
        raise ValueError(
            "Not a Molecule IDE conversation: expected messages with tool calls."
        )

    turns: list[AgentTurn] = []
    models: set[str] = set()
    current: AgentTurn | None = None
    for message in conversation["messages"]:
        content = (_string(message.get("content")) or "").strip()
        timestamp = _string(message.get("timestamp"))
        if message["role"] == "user":
            if message.get("hidden") or not content or _PLATFORM_MESSAGE.match(content):
                continue
            current = None
            turn: AgentTurn = {"role": "user", "text": content, "files": []}
            if timestamp is not None:
                turn["timestamp"] = timestamp
            turns.append(turn)
        elif message["role"] == "assistant":
            if current is None:
                current = {"role": "assistant", "text": "", "files": []}
                if timestamp is not None:
                    current["timestamp"] = timestamp
                turns.append(current)
            if model := _string(message.get("model")):
                current.setdefault("model", model)
                models.add(model)
            if content:
                current["text"] = "\n\n".join(filter(None, (current["text"], content)))
            for call in _tool_calls(message):
                current["files"].extend(_writes(call))

    session: AgentSession = {
        "format": "molecule-ide",
        "harness": "Molecule IDE",
        "turns": [
            turn
            for turn in turns
            if turn["role"] == "user" or turn["text"] or turn["files"]
        ],
    }
    if len(models) == 1:
        session["model"] = next(iter(models))
    start = conversation["createdAt"]
    if start is None:
        start = _string(conversation["messages"][0].get("timestamp"))
    if start is not None:
        session["startedAt"] = start
    return session


class MoleculeIdeTranscript:
    format = "molecule-ide"
    label = "Molecule IDE"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_conversation(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        return read_conversation(transcript["text"])
