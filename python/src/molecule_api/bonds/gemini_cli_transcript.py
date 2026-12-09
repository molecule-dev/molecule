"""Read Gemini CLI session logs, legacy exports, and saved checkpoints."""

from collections.abc import Iterable, Mapping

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
)

_INJECTED = ("/", "?", "<session_context>", "<hook_context>")


def part_text(content: object) -> str:
    parts = content if isinstance(content, list) else [content]
    prose = []
    for part in parts:
        if isinstance(part, str):
            prose.append(part)
        elif (
            isinstance(part, dict)
            and part.get("thought") is not True
            and isinstance(text := part.get("text"), str)
        ):
            prose.append(text)
    return "".join(prose)


def _write(name: object, args: Mapping[str, object]) -> AgentFileWrite | None:
    path = args.get("file_path")
    if not isinstance(path, str) or not path:
        return None
    if name == "write_file" and isinstance(content := args.get("content"), str):
        return {"path": path, "kind": "create", "text": content, "complete": True}
    if name == "replace" and isinstance(content := args.get("new_string"), str):
        return {"path": path, "kind": "edit", "text": content, "complete": True}
    return None


def _header(row: Mapping[str, object]) -> bool:
    return isinstance(row.get("sessionId"), str) and isinstance(
        row.get("projectHash"), str
    )


def _checkpoint(value: object) -> list[Mapping[str, object]] | None:
    history = value if isinstance(value, list) else object_fields(value).get("history")
    if not isinstance(history, list) or not history:
        return None
    if not all(
        isinstance(item, dict)
        and item.get("role") in ("user", "model")
        and isinstance(item.get("parts"), list)
        for item in history
    ):
        return None
    return history if any(item.get("role") == "model" for item in history) else None


def looks_like_gemini_session(text: str) -> bool:
    trimmed = text.strip()
    if not trimmed.startswith(("{", "[")):
        return False
    whole = json_value(trimmed)
    if whole is not None:
        row = object_fields(whole)
        return (_header(row) and isinstance(row.get("messages"), list)) or _checkpoint(
            whole
        ) is not None
    return _header(json_object(trimmed.split("\n", 1)[0]))


def _by_id(messages: object) -> Iterable[tuple[str, Mapping[str, object]]]:
    if isinstance(messages, list):
        for row in map(object_fields, messages):
            if isinstance(identifier := row.get("id"), str):
                yield identifier, row


def _replay(text: str) -> tuple[Mapping[str, object], list[Mapping[str, object]]]:
    metadata: dict[str, object] = {}
    messages: dict[str, Mapping[str, object]] = {}
    for line in text.split("\n"):
        row = json_object(line)
        if isinstance(target := row.get("$rewindTo"), str):
            if target not in messages:
                messages.clear()
            else:
                for identifier in reversed(tuple(messages)):
                    del messages[identifier]
                    if identifier == target:
                        break
        elif isinstance(record_id := row.get("id"), str):
            messages[record_id] = row
        elif isinstance(checkpoint := row.get("$set"), dict):
            if isinstance(checkpoint.get("messages"), list):
                messages = dict(_by_id(checkpoint["messages"]))
            metadata.update(checkpoint)
        elif _header(row):
            metadata.update(row)
            messages.update(_by_id(row.get("messages")))
    return metadata, list(messages.values())


def _record_turns(messages: Iterable[Mapping[str, object]]) -> list[AgentTurn]:
    turns: list[AgentTurn] = []
    assistant: AgentTurn | None = None
    for message in messages:
        kind = message.get("type")
        if kind not in ("user", "gemini"):
            continue
        displayed = message.get("displayContent")
        content = part_text(
            displayed if displayed is not None else message.get("content")
        ).strip()
        at = message.get("timestamp")
        if kind == "user":
            if not content or content.startswith(_INJECTED):
                continue
            user: AgentTurn = {"role": "user", "text": content, "files": []}
            if isinstance(at, str):
                user["timestamp"] = at
            turns.append(user)
            assistant = None
            continue
        if assistant is None:
            assistant = {"role": "assistant", "text": "", "files": []}
            if isinstance(at, str):
                assistant["timestamp"] = at
            turns.append(assistant)
        if not assistant.get("model") and isinstance(
            model := message.get("model"), str
        ):
            assistant["model"] = model
        if content:
            assistant["text"] = "\n\n".join(filter(None, (assistant["text"], content)))
        if isinstance(calls := message.get("toolCalls"), list):
            for call in map(object_fields, calls):
                if call.get("status") == "success" and (
                    write := _write(call.get("name"), object_fields(call.get("args")))
                ):
                    assistant["files"].append(write)
    return turns


def _checkpoint_turns(history: list[Mapping[str, object]]) -> list[AgentTurn]:
    turns: list[AgentTurn] = []
    assistant: AgentTurn | None = None
    skip_reply = False
    for row in history:
        parts = row.get("parts")
        assert isinstance(parts, list)
        text = part_text(parts).strip()
        if row["role"] == "user":
            skip_reply = text.startswith(_INJECTED)
            if text and not skip_reply:
                turns.append({"role": "user", "text": text, "files": []})
                assistant = None
            continue

        calls = [
            object_fields(call)
            for part in map(object_fields, parts)
            if (call := part.get("functionCall")) is not None
        ]
        if skip_reply and not calls:
            skip_reply = False
            continue
        skip_reply = False
        if assistant is None:
            assistant = {"role": "assistant", "text": "", "files": []}
            turns.append(assistant)
        if text:
            assistant["text"] = "\n\n".join(filter(None, (assistant["text"], text)))
        for call in calls:
            if write := _write(call.get("name"), object_fields(call.get("args"))):
                assistant["files"].append(write)
    return turns


def read_gemini_session(text: str) -> AgentSession:
    trimmed = text.strip()
    whole = json_value(trimmed)
    row = object_fields(whole)
    start: object = None
    if (history := _checkpoint(whole)) is not None:
        turns = _checkpoint_turns(history)
    elif _header(row):
        source = row.get("messages")
        turns = (
            _record_turns(map(object_fields, source))
            if isinstance(source, list)
            else []
        )
        start = row.get("startTime")
    elif _header(json_object(trimmed.split("\n", 1)[0])):
        meta, records = _replay(trimmed)
        start = meta.get("startTime")
        turns = _record_turns(records)
    else:
        raise ValueError("Not a Gemini CLI session or /chat save checkpoint")
    session: AgentSession = {
        "format": "gemini-cli",
        "harness": "Gemini CLI",
        "turns": turns,
    }
    if isinstance(start, str):
        session["startedAt"] = start
    attribute_session_model(session)
    return session


class GeminiCliTranscript:
    format = "gemini-cli"
    label = "Gemini CLI"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_gemini_session(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f"Not a Gemini CLI transcript{location}: expected a session or /chat save checkpoint."
            )
        return read_gemini_session(transcript["text"])
