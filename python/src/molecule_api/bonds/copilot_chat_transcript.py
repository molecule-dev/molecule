"""Read VS Code chat exports, including GitHub Copilot and other participants."""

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
    object_fields,
    timestamp,
)


def _parse(text: str) -> tuple[str, list[Mapping[str, object]]] | None:
    document = json_object(text)
    name, requests = document.get("responderUsername"), document.get("requests")
    if not isinstance(name, str) or not isinstance(requests, list):
        return None
    if not all(
        isinstance(request, dict)
        and isinstance(request.get("message"), (str, dict))
        and isinstance(request.get("response"), (list, type(None)))
        for request in requests
    ):
        return None
    return name, requests


def looks_like_chat_export(text: str) -> bool:
    return _parse(text) is not None


def _uri_path(value: object) -> str:
    uri = object_fields(value)
    while isinstance(nested := uri.get("uri"), dict):
        uri = nested
    for field in ("fsPath", "path"):
        if isinstance(path := uri.get(field), str):
            return path
    return ""


def _response(parts: list[object]) -> tuple[str, list[AgentFileWrite]]:
    prose = []
    files: list[AgentFileWrite] = []
    for raw in parts:
        part = object_fields(raw)
        kind = part.get("kind")
        if "kind" not in part and isinstance(value := part.get("value"), str):
            prose.append(value)
        elif kind == "inlineReference":
            name = part.get("name")
            if not isinstance(name, str):
                name = _uri_path(part.get("inlineReference")).rsplit("/", 1)[-1]
            if name:
                prose.append(f"`{name}`")
        elif kind == "textEditGroup":
            path = _uri_path(part.get("uri"))
            groups = part.get("edits")
            if not path or not isinstance(groups, list):
                continue
            inserted = [
                text
                for group in groups
                if isinstance(group, list)
                for edit in group
                if isinstance(text := object_fields(edit).get("text"), str) and text
            ]
            if inserted:
                files.append(
                    {
                        "path": path,
                        "kind": "edit",
                        "text": "\n".join(inserted),
                        "complete": True,
                    }
                )
    return "".join(prose).strip(), files


def read_chat_export(text: str) -> AgentSession:
    parsed = _parse(text)
    if parsed is None:
        raise ValueError("Not a VS Code chat export")
    name, requests = parsed
    turns: list[AgentTurn] = []
    for request in requests:
        if request.get("hiddenFromTranscript"):
            continue
        message = request["message"]
        said = (
            message if isinstance(message, str) else object_fields(message).get("text")
        )
        at = timestamp(request.get("timestamp"))
        if (
            isinstance(said, str)
            and said.strip()
            and not request.get("isSystemInitiated")
        ):
            user: AgentTurn = {"role": "user", "text": said.strip(), "files": []}
            if at is not None:
                user["timestamp"] = at
            turns.append(user)
        response = request.get("response")
        reply, files = _response(response if isinstance(response, list) else [])
        if reply or files:
            if turns and turns[-1]["role"] == "assistant":
                turns[-1]["text"] = "\n\n".join(
                    filter(None, (turns[-1]["text"], reply))
                )
                turns[-1]["files"].extend(files)
            else:
                assistant: AgentTurn = {
                    "role": "assistant",
                    "text": reply,
                    "files": files,
                }
                if at is not None:
                    assistant["timestamp"] = at
                if isinstance(model := request.get("modelId"), str):
                    assistant["model"] = model
                turns.append(assistant)
    harness = (
        "GitHub Copilot Chat"
        if "copilot" in name.casefold()
        else f"VS Code Chat ({name})"
    )
    session: AgentSession = {
        "format": "copilot-chat",
        "harness": harness,
        "turns": turns,
    }
    if turns and (start := turns[0].get("timestamp")) is not None:
        session["startedAt"] = start
    attribute_session_model(session)
    return session


class CopilotChatTranscript:
    format = "copilot-chat"
    label = "GitHub Copilot Chat"

    def detect(self, transcript: TranscriptInput) -> bool:
        return looks_like_chat_export(transcript["text"])

    def read(self, transcript: TranscriptInput) -> AgentSession:
        if not self.detect(transcript):
            filename = transcript.get("fileName")
            location = f" ({filename})" if filename else ""
            raise ValueError(
                f'Not a GitHub Copilot Chat transcript{location}: expected the JSON from VS Code "Export Chat".'
            )
        return read_chat_export(transcript["text"])
