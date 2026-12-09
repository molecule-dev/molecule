"""Read the Markdown format from Cursor's Export Chat command."""

import re

from molecule_api.agent_transcript import AgentSession, AgentTurn, TranscriptInput

_EXPORTED = re.compile(r"_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*")
_SPEAKER = re.compile(r"\*\*(User|Cursor)\*\*\s*")


def _lines(text: str) -> list[str]:
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def looks_like_cursor_export(text: str) -> bool:
    lines = [line for line in _lines(text) if line.strip()]
    return (
        len(lines) > 2
        and lines[0].startswith("# ")
        and _EXPORTED.fullmatch(lines[1]) is not None
        and any(_SPEAKER.fullmatch(line) for line in lines[2:])
    )


def read_cursor_export(text: str) -> AgentSession:
    """Extract speaker turns and the Cursor version, preserving Markdown content."""
    turns: list[AgentTurn] = []
    session: AgentSession = {"format": "cursor", "harness": "Cursor", "turns": turns}
    lines = _lines(text)
    for line in lines:
        if header := _EXPORTED.fullmatch(line):
            if header[1]:
                session["harnessVersion"] = header[1]
            break

    markers = [
        (index, match[1])
        for index, line in enumerate(lines)
        if (match := _SPEAKER.fullmatch(line))
    ]
    for offset, (start, speaker) in enumerate(markers):
        end = markers[offset + 1][0] if offset + 1 < len(markers) else len(lines)
        body = lines[start + 1 : end]
        while body and not body[-1].strip():
            body.pop()
        if body and body[-1].strip() == "---":
            body.pop()
        content = "\n".join(body).strip()
        if not content:
            continue
        role = "user" if speaker == "User" else "assistant"
        if turns and turns[-1]["role"] == role:
            turns[-1]["text"] += "\n\n" + content
        else:
            turns.append({"role": role, "text": content, "files": []})
    return session


class CursorTranscript:
    format = "cursor"
    label = "Cursor"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_cursor_export(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f'Not a Cursor transcript{location}: expected a Cursor "Export Chat" Markdown file.'
            )
        return read_cursor_export(transcript["text"])
