"""JSON and timestamp normalization shared by exported chat readers."""

import json
from collections.abc import Mapping
from datetime import UTC, datetime

from molecule_api.agent_transcript import AgentSession


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, dict) else {}


def json_value(text: str) -> object:
    try:
        return json.loads(text)
    except (ValueError, RecursionError):
        return None


def json_object(text: str) -> Mapping[str, object]:
    if not text.lstrip().startswith("{"):
        return {}
    return object_fields(json_value(text))


def timestamp(value: object) -> str | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        instant = datetime.fromtimestamp(int(value) / 1000, UTC)
    except (ValueError, OverflowError, OSError):
        return None
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def attribute_session_model(session: AgentSession) -> None:
    models = {model for turn in session["turns"] if (model := turn.get("model"))}
    if len(models) == 1:
        session["model"] = next(iter(models))
