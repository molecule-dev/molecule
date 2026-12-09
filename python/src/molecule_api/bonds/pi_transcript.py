"""Read Pi's branching JSONL sessions and terminal JSON event stream."""

from collections.abc import Mapping

from molecule_api.agent_transcript import (
    AgentFileWrite,
    AgentSession,
    AgentTurn,
    TranscriptInput,
)
from molecule_api.bonds.transcript_export import (
    attribute_session_model,
    json_object,
    json_value,
    object_fields,
    timestamp,
)


def _header(text: str) -> Mapping[str, object]:
    row = json_object(text.split("\n", 1)[0])
    if (
        row.get("type") != "session"
        or not isinstance(row.get("id"), str)
        or not isinstance(row.get("cwd"), str)
    ):
        return {}
    if "version" in row:
        version = row["version"]
        if (
            not isinstance(version, (int, float))
            or isinstance(version, bool)
            or not 1 <= version <= 3
        ):
            return {}
    return row


def looks_like_pi_session(text: str) -> bool:
    return bool(_header(text))


def _conversation(
    records: list[Mapping[str, object]],
) -> list[tuple[Mapping[str, object], str | None]]:
    entries = {
        identifier: row
        for row in records
        if isinstance(identifier := row.get("id"), str)
    }
    if not entries:
        return [
            (message, timestamp(message.get("timestamp")))
            for row in records
            if row.get("type") == "message_end"
            and (message := object_fields(row.get("message")))
        ]
    current: object = next(
        row["id"] for row in reversed(records) if isinstance(row.get("id"), str)
    )
    seen = set()
    messages = []
    while isinstance(current, str) and current in entries and current not in seen:
        seen.add(current)
        row = entries[current]
        if row.get("type") == "message" and (
            message := object_fields(row.get("message"))
        ):
            at = row.get("timestamp")
            messages.append((message, at if isinstance(at, str) else None))
        current = row.get("parentId")
    messages.reverse()
    return messages


def _prose(content: object) -> str:
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    return "\n\n".join(
        text
        for value in content
        if (part := object_fields(value)).get("type") == "text"
        and isinstance(raw := part.get("text"), str)
        and (text := raw.strip())
    )


def _edit_texts(args: Mapping[str, object]) -> list[str]:
    edits = args.get("edits")
    if isinstance(edits, str):
        edits = json_value(edits)
        if edits is None:
            return []
    items = list(edits) if isinstance(edits, list) else [edits]
    if isinstance(args.get("oldText"), str) and isinstance(args.get("newText"), str):
        items.append(args)
    return [
        value
        for item in items
        if isinstance(value := object_fields(item).get("newText"), str)
    ]


def _writes(call: Mapping[str, object]) -> list[AgentFileWrite]:
    args = object_fields(call.get("arguments"))
    path = args.get("path")
    if not isinstance(path, str) or not path:
        return []
    if call.get("name") == "write" and isinstance(content := args.get("content"), str):
        return [{"path": path, "kind": "create", "text": content, "complete": True}]
    if call.get("name") == "edit":
        return [
            {"path": path, "kind": "edit", "text": text, "complete": True}
            for text in _edit_texts(args)
        ]
    return []


def read_pi_session(text: str) -> AgentSession:
    header = _header(text)
    if not header:
        raise ValueError("Not a Pi session")
    records = [row for line in text.split("\n")[1:] if (row := json_object(line))]
    messages = _conversation(records)
    succeeded = {
        identifier
        for entry in [
            *(
                message
                for message, _ in messages
                if message.get("role") == "toolResult"
                and message.get("isError") is not True
            ),
            *(
                row
                for row in records
                if row.get("type") == "tool_execution_end"
                and row.get("isError") is False
            ),
        ]
        if isinstance(identifier := entry.get("toolCallId"), str)
    }
    turns: list[AgentTurn] = []
    assistant: AgentTurn | None = None
    for message, at in messages:
        content = message.get("content")
        text_content = _prose(content)
        if message.get("role") == "user":
            if text_content:
                user: AgentTurn = {"role": "user", "text": text_content, "files": []}
                if at is not None:
                    user["timestamp"] = at
                turns.append(user)
                assistant = None
        elif message.get("role") == "assistant":
            if assistant is None:
                assistant = {"role": "assistant", "text": "", "files": []}
                if at is not None:
                    assistant["timestamp"] = at
                if isinstance(model := message.get("model"), str):
                    assistant["model"] = model
                turns.append(assistant)
            if text_content:
                assistant["text"] = "\n\n".join(
                    filter(None, (assistant["text"], text_content))
                )
            if isinstance(content, list):
                for part in map(object_fields, content):
                    if (
                        part.get("type") == "toolCall"
                        and isinstance(identifier := part.get("id"), str)
                        and identifier in succeeded
                    ):
                        assistant["files"].extend(_writes(part))

    session: AgentSession = {
        "format": "pi",
        "harness": "Pi",
        "turns": [
            turn
            for turn in turns
            if turn["role"] == "user" or turn["text"] or turn["files"]
        ],
    }
    if isinstance(start := header.get("timestamp"), str):
        session["startedAt"] = start
    attribute_session_model(session)
    return session


class PiTranscript:
    format = "pi"
    label = "Pi"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_pi_session(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f"Not a Pi transcript{location}: expected a Pi JSONL session."
            )
        return read_pi_session(transcript["text"])
