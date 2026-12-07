"""Read Aider's Markdown chat history and applied file edits."""

import re
from itertools import groupby, pairwise
from typing import Literal, NamedTuple

from molecule_api.agent_transcript import (
    AgentFileWrite,
    AgentSession,
    AgentTurn,
    TranscriptInput,
)

_START = re.compile(
    r"^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*$",
    re.MULTILINE,
)
_USER = re.compile(r"#### (.*?) {2}")
_TOOL = re.compile(r">(?: (.*?))? {2}")
_MODEL = re.compile(r"^(?:Main model|Model): (\S+) with ")
_APPLIED = re.compile(r"Applied edit to (.+)")
_FENCE = re.compile(r"`{3,}")


class EditBlock(NamedTuple):
    path: str
    search: str
    replace: str


def looks_like_aider_history(text: str) -> bool:
    return _START.search(text) is not None


def _line_kind(line: str) -> Literal["user", "assistant", "tool"]:
    if _USER.fullmatch(line):
        return "user"
    if _TOOL.fullmatch(line):
        return "tool"
    return "assistant"


def edit_blocks_of(text: str) -> list[EditBlock]:
    """Read the named SEARCH/REPLACE blocks carried in an Aider response."""
    lines = text.split("\n")
    blocks = []
    index = 0
    while index < len(lines):
        if lines[index].strip() != "<<<<<<< SEARCH":
            index += 1
            continue
        path = ""
        for line in reversed(lines[max(0, index - 3) : index]):
            candidate = line.strip()
            if candidate and not _FENCE.match(candidate):
                path = candidate.lstrip("*`# \t").rstrip("*`: \t")
                break
        start = index + 1
        middle = start
        while middle < len(lines) and lines[middle].strip() != "=======":
            middle += 1
        end = middle + 1
        while end < len(lines) and lines[end].strip() != ">>>>>>> REPLACE":
            end += 1
        if path:
            blocks.append(
                EditBlock(
                    path,
                    "\n".join(lines[start:middle]),
                    "\n".join(lines[middle + 1 : end]),
                )
            )
        index = end + 1
    return blocks


def _whole_file(text: str, path: str) -> str | None:
    lines = text.split("\n")
    for index, (filename, fence) in enumerate(pairwise(lines)):
        if filename.strip() == path and (marker := _FENCE.match(fence.strip())):
            body = []
            for line in lines[index + 2 :]:
                if line.strip() == marker[0]:
                    break
                body.append(line)
            return "\n".join(body)
    return None


def _file_writes(reply: str, applied: list[str]) -> list[AgentFileWrite]:
    if not applied:
        return []
    blocks = edit_blocks_of(reply)
    writes: list[AgentFileWrite] = []
    for path in applied:
        matched = [
            block
            for block in blocks
            if block.path == path
            or block.path.endswith("/" + path)
            or path.endswith("/" + block.path)
        ]
        if matched:
            writes.extend(
                {
                    "path": path,
                    "kind": "edit" if block.search.strip() else "create",
                    "text": block.replace,
                    "complete": True,
                }
                for block in matched
            )
        elif (whole := _whole_file(reply, path)) is not None:
            writes.append(
                {"path": path, "kind": "create", "text": whole, "complete": True}
            )
        else:
            writes.append({"path": path, "kind": "edit", "text": "", "complete": False})
    return writes


def read_aider_history(text: str) -> AgentSession:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    starts = list(_START.finditer(normalized))
    turns: list[AgentTurn] = []
    session: AgentSession = {"format": "aider", "harness": "Aider", "turns": turns}
    if not starts:
        return session
    session["startedAt"] = f"{starts[0][1]}T{starts[0][2]}"
    models: set[str] = set()
    model: str | None = None
    for position, start in enumerate(starts):
        end = (
            starts[position + 1].start()
            if position + 1 < len(starts)
            else len(normalized)
        )
        assistant: AgentTurn | None = None
        applied: list[str] = []
        for kind, lines in groupby(
            normalized[start.end() : end].split("\n"), key=_line_kind
        ):
            if kind == "tool":
                for line in lines:
                    marker = _TOOL.fullmatch(line)
                    tool = marker[1] or "" if marker else ""
                    if match := _MODEL.match(tool):
                        model = match[1]
                        models.add(model)
                    if assistant is not None and (match := _APPLIED.fullmatch(tool)):
                        applied.append(match[1].strip())
            elif kind == "user":
                prompt = "\n".join(
                    match[1] for line in lines if (match := _USER.fullmatch(line))
                ).strip()
                if not prompt or prompt == "<blank>" or prompt.startswith("/"):
                    continue
                if assistant is not None:
                    assistant["files"] = _file_writes(assistant["text"], applied)
                applied.clear()
                assistant = None
                turns.append({"role": "user", "text": prompt, "files": []})
            else:
                reply = "\n".join(lines).strip()
                if not reply:
                    continue
                if assistant is None:
                    assistant = {"role": "assistant", "text": reply, "files": []}
                    if model is not None:
                        assistant["model"] = model
                    turns.append(assistant)
                else:
                    assistant["text"] += "\n\n" + reply
        if assistant is not None:
            assistant["files"] = _file_writes(assistant["text"], applied)
    if len(models) == 1:
        session["model"] = next(iter(models))
    return session


class AiderTranscript:
    format = "aider"
    label = "Aider"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_aider_history(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f"Not an Aider transcript{location}: expected a .aider.chat.history.md file."
            )
        return read_aider_history(transcript["text"])
