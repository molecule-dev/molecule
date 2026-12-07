"""Collect chat text and read JSON responses returned by model-backed pipelines."""

import json
import re

from molecule_api.ai import AI, ChatParams
from molecule_api.bond import BondRegistry

_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.IGNORECASE | re.DOTALL)


async def prompt_text(
    bonds: BondRegistry, prompt: str, model: str | None, temperature: float
) -> str:
    request: ChatParams = {
        "messages": [{"role": "user", "content": prompt}],
        "temperature": temperature,
    }
    if model is not None:
        request["model"] = model
    provider = AI(bonds).require_provider()
    return "".join(
        [
            event["content"]
            async for event in provider.chat(request)
            if event["type"] == "text"
        ]
    )


def _reject_constant(_: str) -> None:
    raise ValueError("A JSON number must be finite")


def parse_chat_json(raw: str) -> object | None:
    fenced = _FENCE.search(raw)
    body = (fenced[1] if fenced else raw).strip()
    obj_at, array_at = body.find("{"), body.find("[")
    use_array = array_at >= 0 and (obj_at < 0 or array_at < obj_at)
    start, end = (array_at, body.rfind("]")) if use_array else (obj_at, body.rfind("}"))
    if 0 <= start < end:
        body = body[start : end + 1]
    try:
        return json.loads(body, parse_constant=_reject_constant)
    except ValueError:
        return None
