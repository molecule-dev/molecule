"""Read Claude Code session JSONL and terminal conversation exports."""

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from molecule_api.agent_transcript import (
    AgentFileWrite,
    AgentSession,
    AgentTurn,
    TranscriptInput,
)

_INJECTED = re.compile(
    r"^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>"
)
_USER = re.compile(r"^(?:❯|>) ?(.*)$")
_ASSISTANT = re.compile(r"^(?:●|⏺) ?(.*)$")
_STATUS = re.compile(r"^✻ ")
_TOOL_CALL = re.compile(r"^([A-Z][A-Za-z]*)\((.*)\)\s*$")
_RESULT = re.compile(r"^\s*⎿\s*(.*)$")
_NUMBERED = re.compile(r"^\s{2,}(\d+) ?(.*)$")
_MORE = re.compile(r"…\s*\+?[0-9]+ lines?|ctrl\+o to expand")
_VERSION = re.compile(r"Claude Code v([\d.]+)")
_HEADER = re.compile(r"^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d", re.MULTILINE)
_HEADER_PREFIX = re.compile(r"^[\s▐▛█▜▝▘▀▄▌▗▖]+")
_LIST = re.compile(r"^(?:[-*•]|\d+\.) ")
_INDENTED = re.compile(r"^\s+\S")


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _string(value: object) -> str | None:
    return value if isinstance(value, str) else None


def looks_like_session_jsonl(text: str) -> bool:
    seen = 0
    for raw in text.split("\n"):
        line = raw.strip()
        if not line:
            continue
        if not line.startswith("{"):
            return False
        try:
            record = _object(json.loads(line))
        except (ValueError, RecursionError):
            return False
        if (
            record.get("type") in ("user", "assistant")
            and record.get("message")
            and (record.get("sessionId") or record.get("uuid"))
        ):
            return True
        seen += 1
        if seen > 20:
            return False
    return False


def _tool_writes(block: Mapping[str, object]) -> list[AgentFileWrite]:
    inputs = _object(block.get("input"))
    path = _string(inputs.get("file_path"))
    if path is None:
        path = _string(inputs.get("path"))
    if not path:
        return []
    name = block.get("name")
    if name == "Write" and isinstance(content := inputs.get("content"), str):
        return [{"path": path, "kind": "create", "text": content, "complete": True}]
    if name == "Edit" and isinstance(edit := inputs.get("new_string"), str):
        return [{"path": path, "kind": "edit", "text": edit, "complete": True}]
    if name == "MultiEdit" and isinstance(edits := inputs.get("edits"), list):
        return [
            {"path": path, "kind": "edit", "text": text, "complete": True}
            for entry in edits
            if isinstance(text := _object(entry).get("new_string"), str)
        ]
    return []


def _blocks(data: object) -> list[Mapping[str, object]]:
    if isinstance(data, str):
        return [{"type": "text", "text": data}]
    return list(map(_object, data)) if isinstance(data, list) else []


def read_session_jsonl(text: str) -> AgentSession:
    turns: list[AgentTurn] = []
    session: AgentSession = {
        "format": "claude-code",
        "harness": "Claude Code",
        "turns": turns,
    }
    active = None
    models: set[str] = set()
    for raw in text.split("\n"):
        if not raw.lstrip().startswith("{"):
            continue
        try:
            record = _object(json.loads(raw))
        except (ValueError, RecursionError):
            continue
        kind = record.get("type")
        if (
            kind not in ("user", "assistant")
            or record.get("isSidechain")
            or record.get("isMeta")
        ):
            continue
        timestamp = _string(record.get("timestamp"))
        if timestamp is not None:
            session.setdefault("startedAt", timestamp)
        if (version := _string(record.get("version"))) is not None:
            session.setdefault("harnessVersion", version)
        message = _object(record.get("message"))
        blocks = _blocks(message.get("content"))
        if kind == "user":
            typed = [
                text
                for block in blocks
                if block.get("type") == "text"
                and isinstance(text := block.get("text"), str)
                and not _INJECTED.match(text)
            ]
            if not typed:
                continue
            active = None
            user: AgentTurn = {
                "role": "user",
                "text": "\n\n".join(typed).strip(),
                "files": [],
            }
            if timestamp is not None:
                user["timestamp"] = timestamp
            turns.append(user)
            continue
        if active is None:
            active = {"role": "assistant", "text": "", "files": []}
            if timestamp is not None:
                active["timestamp"] = timestamp
            turns.append(active)
        if (model := _string(message.get("model"))) and not model.startswith("<"):
            active.setdefault("model", model)
            models.add(model)
        for block in blocks:
            if (
                block.get("type") == "text"
                and (prose := _string(block.get("text")))
                and prose.strip()
            ):
                active["text"] = "\n\n".join(
                    part for part in (active["text"], prose.strip()) if part
                )
            elif block.get("type") == "tool_use":
                active["files"].extend(_tool_writes(block))
    session["turns"] = [
        turn
        for turn in turns
        if turn["role"] == "user" or turn["text"] or turn["files"]
    ]
    if len(models) == 1:
        session["model"] = next(iter(models))
    return session


def looks_like_export_text(text: str) -> bool:
    if _HEADER.search(text[:600]):
        return True
    return bool(
        re.search(r"^(?:❯|>) \S", text, re.MULTILINE)
        and re.search(r"^(?:●|⏺) \S", text, re.MULTILINE)
    )


def _unwrap(lines: list[str]) -> str:
    paragraphs = []
    current: list[str] = []
    in_list = False

    def finish() -> None:
        nonlocal in_list
        if current:
            paragraphs.append(("\n" if in_list else " ").join(current))
            current.clear()
        in_list = False

    for raw in lines:
        line = raw.rstrip()
        if not line:
            finish()
        elif _LIST.match(line):
            if not in_list:
                finish()
                in_list = True
            current.append(line)
        elif in_list and _INDENTED.match(line):
            current[-1] += " " + line.strip()
        else:
            if in_list:
                finish()
            current.append(line.strip())
    finish()
    return "\n\n".join(paragraphs)


def _export_write(name: str, argument: str, body: list[str]) -> AgentFileWrite | None:
    if name not in {"Write", "Update", "Edit", "MultiEdit"}:
        return None
    out: list[str] = []
    complete = True
    kept = False
    for raw in body:
        if _MORE.search(raw):
            complete = False
        elif _RESULT.match(raw):
            continue
        elif item := _NUMBERED.match(raw):
            text = item[2].rstrip()
            kept = "No newline at end of file" not in text and (
                name == "Write" or text.startswith("+")
            )
            if kept:
                out.append(text if name == "Write" else text[1:])
        elif raw.strip() and kept:
            out[-1] += raw.strip()
    return {
        "path": argument.strip(),
        "kind": "create" if name == "Write" else "edit",
        "text": "\n".join(out),
        "complete": complete and bool(out),
    }


@dataclass
class _ExportBlock:
    kind: str
    first: str
    body: list[str] = field(default_factory=list)


def _export_blocks(lines: list[str]) -> list[_ExportBlock]:
    blocks: list[_ExportBlock] = []
    current = None
    for line in lines:
        if user := _USER.match(line):
            current = _ExportBlock("user", user[1])
            blocks.append(current)
        elif assistant := _ASSISTANT.match(line):
            current = _ExportBlock(
                "tool" if _TOOL_CALL.match(assistant[1]) else "assistant", assistant[1]
            )
            blocks.append(current)
        elif _STATUS.match(line):
            current = None
        elif current is not None:
            current.body.append(line)
    return blocks


def read_export_text(text: str) -> AgentSession:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    version = _VERSION.search("\n".join(lines[:8]))
    model = next(
        (
            line.split(" · ")[0].strip()
            for raw in lines[:6]
            if " · " in (line := _HEADER_PREFIX.sub("", raw))
            and "Claude Code v" not in line
        ),
        "",
    )
    turns: list[AgentTurn] = []
    active: AgentTurn | None = None
    for block in _export_blocks(lines):
        if block.kind == "user":
            body = []
            for line in block.body:
                if not line.strip():
                    break
                body.append(line.removeprefix("  "))
            turns.append(
                {
                    "role": "user",
                    "text": _unwrap([block.first, *body]).replace("\n\n", " ").strip(),
                    "files": [],
                }
            )
            active = None
            continue
        if active is None:
            active = {"role": "assistant", "text": "", "files": []}
            if model:
                active["model"] = model
            turns.append(active)
        if block.kind == "tool":
            call = _TOOL_CALL.match(block.first)
            if call and (write := _export_write(call[1], call[2], block.body)):
                active["files"].append(write)
        elif prose := _unwrap(
            [block.first, *(line.removeprefix("  ") for line in block.body)]
        ):
            active["text"] = "\n\n".join(
                part for part in (active["text"], prose) if part
            )
    session: AgentSession = {
        "format": "claude-code",
        "harness": "Claude Code",
        "turns": [
            turn
            for turn in turns
            if turn["role"] == "user" or turn["text"] or turn["files"]
        ],
    }
    if version:
        session["harnessVersion"] = version[1]
    if model:
        session["model"] = model
    return session


class ClaudeCodeTranscript:
    format = "claude-code"
    label = "Claude Code"

    def detect(self, transcript: TranscriptInput) -> bool:
        text = transcript["text"]
        return looks_like_session_jsonl(text) or looks_like_export_text(text)

    def read(self, transcript: TranscriptInput) -> AgentSession:
        text = transcript["text"]
        if looks_like_session_jsonl(text):
            return read_session_jsonl(text)
        if looks_like_export_text(text):
            return read_export_text(text)
        raise ValueError(
            "Expected a Claude Code session JSONL log or terminal conversation export."
        )
