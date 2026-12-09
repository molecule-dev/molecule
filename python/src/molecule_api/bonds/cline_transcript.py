"""Read Cline and Roo Code task histories from their UI message exports."""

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
from molecule_api.bonds.codex_transcript import writes_of_patch
from molecule_api.bonds.transcript_export import json_object, timestamp

_SEARCH = re.compile(r"(?:-{7,}|<{7}) SEARCH")
_REPLACE = re.compile(r"(?:\+{7,}|>{7}) REPLACE")
_ROO_LOCATION = re.compile(r":start_line:[0-9]+|-{7}")


class Replacement(TypedDict):
    text: str
    create: bool


def _parse(text: str) -> list[Mapping[str, object]] | None:
    if not text.lstrip().startswith("["):
        return None
    try:
        result = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if (
        isinstance(result, list)
        and result
        and all(
            isinstance(row, dict)
            and type(row.get("ts")) in (int, float)
            and row.get("type") in ("say", "ask")
            for row in result
        )
    ):
        return result
    return None


def looks_like_ui_messages(text: str) -> bool:
    return any(
        row.get("say") in ("task", "text", "user_feedback")
        for row in (_parse(text) or ())
    )


def replacements_of(diff: str) -> list[Replacement]:
    lines = diff.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if not any(_SEARCH.fullmatch(line.strip()) for line in lines):
        if not any(line.startswith("*** Begin Patch") for line in lines):
            return []
        return [
            {"text": write["text"], "create": write["kind"] == "create"}
            for write in writes_of_patch(diff, include_move_lines=False)
        ]
    out: list[Replacement] = []
    search: list[str] = []
    replacement: list[str] = []
    mode = "none"
    for raw in lines:
        line = raw.strip()
        if _SEARCH.fullmatch(line):
            search.clear()
            replacement.clear()
            mode = "search"
        elif mode == "search":
            if line == "=======":
                mode = "replace"
            elif not _ROO_LOCATION.fullmatch(line):
                search.append(raw)
        elif mode == "replace":
            if _REPLACE.fullmatch(line):
                out.append(
                    {
                        "text": "\n".join(replacement),
                        "create": not "".join(search).strip(),
                    }
                )
                mode = "none"
            else:
                replacement.append(raw)
    return out


def _writes(text: str) -> list[AgentFileWrite]:
    tool = json_object(text)
    name, path = tool.get("tool"), tool.get("path")
    if (
        not isinstance(path, str)
        or not path
        or name not in ("newFileCreated", "editedExistingFile", "appliedDiff")
    ):
        return []
    content = tool.get("content")
    if name == "newFileCreated" and isinstance(content, str):
        return [{"path": path, "kind": "create", "text": content, "complete": True}]
    if isinstance(diff := tool.get("diff"), str) and (
        replacements := replacements_of(diff)
    ):
        return [
            {
                "path": path,
                "kind": "create" if item["create"] else "edit",
                "text": item["text"],
                "complete": True,
            }
            for item in replacements
        ]
    if isinstance(content, str):
        return [{"path": path, "kind": "create", "text": content, "complete": True}]
    return [{"path": path, "kind": "edit", "text": "", "complete": False}]


def _ask_prose(text: str) -> str:
    data = json_object(text)
    for key in ("question", "response"):
        if isinstance(prose := data.get(key), str):
            return prose
    return text


def read_ui_messages(text: str) -> AgentSession:
    messages = _parse(text)
    if not messages:
        raise ValueError("Not a Cline or Roo Code UI message export")
    cline = any(row.get("say") == "task" for row in messages)
    turns: list[AgentTurn] = []
    seen_writes: set[tuple[str, str, str]] = set()
    assistant: AgentTurn | None = None
    saw_task = False
    for row in messages:
        if row.get("partial"):
            continue
        say, ask = row.get("say"), row.get("ask")
        kind = row["type"]
        content = row.get("text")
        raw = content if isinstance(content, str) else ""
        at = timestamp(row.get("ts"))
        if kind == "say" and (
            say in ("task", "user_feedback")
            or (say == "text" and not cline and not saw_task)
        ):
            if say != "user_feedback":
                saw_task = True
            if raw.strip():
                user: AgentTurn = {"role": "user", "text": raw.strip(), "files": []}
                if at is not None:
                    user["timestamp"] = at
                turns.append(user)
                assistant = None
            continue

        reply = ""
        files: list[AgentFileWrite] = []
        if (kind == "say" and say == "text") or "completion_result" in (say, ask):
            reply = raw.strip()
        elif kind == "ask" and ask in ("followup", "plan_mode_respond"):
            reply = _ask_prose(raw).strip()
        elif "tool" in (say, ask):
            files = _writes(raw)
            if not files:
                continue
        else:
            continue
        if assistant is None:
            assistant = {"role": "assistant", "text": "", "files": []}
            if at is not None:
                assistant["timestamp"] = at
            turns.append(assistant)
        if reply and not assistant["text"].endswith(reply):
            assistant["text"] = "\n\n".join(filter(None, (assistant["text"], reply)))
        for write in files:
            key = (write["path"], write["kind"], write["text"])
            if key not in seen_writes:
                seen_writes.add(key)
                assistant["files"].append(write)

    session: AgentSession = {
        "format": "cline",
        "harness": "Cline" if cline else "Roo Code",
        "turns": [
            turn
            for turn in turns
            if turn["role"] == "user" or turn["text"] or turn["files"]
        ],
    }
    if (start := timestamp(messages[0].get("ts"))) is not None:
        session["startedAt"] = start
    return session


class ClineTranscript:
    format = "cline"
    label = "Cline / Roo Code"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_ui_messages(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f"Not a Cline / Roo Code transcript{location}: expected a task's ui_messages.json."
            )
        return read_ui_messages(transcript["text"])
