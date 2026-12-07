"""Read explicit Markdown or plain-text chat markers outside fenced code."""

import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal

from molecule_api.agent_transcript import AgentSession, AgentTurn, TranscriptInput

USER_NAMES = ("user", "human", "you", "me")
ASSISTANT_NAMES = (
    "assistant",
    "ai",
    "bot",
    "model",
    "agent",
    "claude",
    "chatgpt",
    "gpt",
    "gemini",
    "copilot",
    "cursor",
)
type Speaker = Literal["user", "assistant"]
_NAME = "(" + "|".join((*USER_NAMES, *ASSISTANT_NAMES)) + ")"
_MARKERS = {
    "heading": re.compile(r"^#{1,4}\s+" + _NAME + r"\s*:?\s*$", re.IGNORECASE),
    "bold": re.compile(r"^\*\*" + _NAME + r"(?::\*\*|\*\*:?)\s*(.*)$", re.IGNORECASE),
    "plain": re.compile(r"^" + _NAME + r":\s*(.*)$", re.IGNORECASE),
}
_FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
_RULE = re.compile(r"\n+-{3,}\s*$")


@dataclass(frozen=True)
class _SpeakerMarker:
    style: str
    role: Speaker
    rest: str


def _lines(text: str) -> Iterable[tuple[str, bool]]:
    fence = None
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        was_fenced = fence is not None
        marker = _FENCE.match(line)
        if marker:
            character = marker[1][0]
            if fence is None:
                fence = character
            elif fence == character:
                fence = None
        yield line, was_fenced or marker is not None


def _speaker(line: str, only: str | None = None) -> _SpeakerMarker | None:
    for style in (only,) if only is not None else _MARKERS:
        if match := _MARKERS[style].match(line):
            role: Speaker = "user" if match[1].lower() in USER_NAMES else "assistant"
            rest = match[2].strip() if match.lastindex == 2 else ""
            return _SpeakerMarker(style, role, rest)
    return None


def chat_style(text: str) -> str | None:
    style = None
    roles = set()
    for line, fenced in _lines(text):
        if not fenced and (speaker := _speaker(line, style)):
            style = speaker.style
            roles.add(speaker.role)
            if len(roles) == 2:
                return style
    return None


def looks_like_markdown_chat(text: str) -> bool:
    return chat_style(text) is not None


def read_markdown_chat(text: str) -> AgentSession:
    style = chat_style(text)
    if style is None:
        raise ValueError(
            "A Markdown chat requires both user and assistant markers in the same style."
        )
    turns: list[AgentTurn] = []
    role: Speaker | None = None
    body: list[str] = []

    def finish() -> None:
        message = "\n".join(body).strip()
        if role is not None and message:
            if turns and turns[-1]["role"] == role:
                turns[-1]["text"] += "\n\n" + message
            else:
                turns.append({"role": role, "text": message, "files": []})

    for line, fenced in _lines(text):
        marker = _speaker(line, style) if not fenced else None
        if marker:
            finish()
            role = marker.role
            body = [marker.rest] if marker.rest else []
        elif role is not None:
            body.append(line)
    finish()
    for turn in turns:
        turn["text"] = _RULE.sub("", turn["text"]).strip()
    return {"format": "markdown-chat", "harness": "Markdown chat", "turns": turns}


class MarkdownChatTranscript:
    format = "markdown-chat"
    label = "Markdown chat"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_markdown_chat(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        return read_markdown_chat(transcript["text"])
