"""Verify API-level AI registration and language-model translation."""

import json

import pytest

from molecule_api.ai import AI, estimate_image_input_tokens
from molecule_api.ai_translation import AITranslation
from molecule_api.bond import BondRegistry
from molecule_api.bonds.llm_translation import LlmTranslation, LlmTranslationError
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import create_app


class ModelFixture:
    def __init__(self, name, responses=()):
        self.name = name
        self.requests = []
        self.responses = iter(responses)

    def estimate_image_input_tokens(self, image):
        value = {
            "known": 42,
            "invalid": -1,
            "infinite": float("inf"),
            "bool": True,
        }.get(image["model"])
        return {"known": True, "upperBoundTokens": value}

    async def chat(self, request):
        self.requests.append(request)
        value = next(self.responses)
        if isinstance(value, dict):
            yield value
            return
        yield {"type": "keep_alive"}
        whole = (
            json.dumps({"translations": value}) if isinstance(value, list) else value
        )
        for fragment in (whole[:8], whole[8:]):
            yield {"type": "text", "content": fragment}
        yield {"type": "done", "usage": {"inputTokens": 10, "outputTokens": 5}}


def test_ai_app_scoped_provider_selection_and_bounds():
    primary, alternate = ModelFixture("a"), ModelFixture("b")
    registry = BondRegistry()
    ai = AI(registry)
    with pytest.raises(LookupError, match="configured"):
        ai.require_provider()
    assert ai.get_provider() is None and not ai.has_provider()
    ai.set_provider("a", primary)
    assert ai.has_provider() and AI(registry).get_provider() is primary
    ai.set_provider("b", alternate)
    assert AI(registry).get_provider() is None
    with pytest.raises(LookupError, match="Multiple named AI"):
        ai.require_provider()
    assert ai.get_provider_by_name("b") is alternate
    assert ai.get_all_providers() == {"a": primary, "b": alternate}
    ai.set_provider(alternate)
    assert AI(registry).require_provider() is alternate
    other = BondRegistry()
    other.bond("ai", "only", primary)
    assert AI(other).require_provider() is primary
    assert not AI(other).has_provider()
    assert estimate_image_input_tokens(
        primary, {"model": "known", "mediaType": "image/png"}
    ) == {"known": True, "upperBoundTokens": 42}
    for model in ("absent", "infinite", "invalid", "bool"):
        assert estimate_image_input_tokens(
            primary, {"model": model, "mediaType": "image/png"}
        ) == {"known": False}


async def test_llm_translation_splits_batches_and_preserves_literals_in_generated_app():
    model = ModelFixture(
        "fixture",
        ["model text without JSON", ["Hallo ⟦0⟧"], ["missing"], ["still missing"]],
    )
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    ai = AI(bonds)
    ai.set_provider("fixture", model)
    translation = AITranslation(bonds)
    translation.set_provider(
        LlmTranslation(
            model="translator", batch_size=3, instructions="Keep product names."
        )
    )
    app = create_app(bonds)
    async with app.router.lifespan_context(app):
        original = ["Hello {{name}}", "Fallback {{name}}"]
        assert await translation.translate(
            {
                "text": original,
                "targetLang": "de",
                "sourceLang": "en",
                "protect": ["{{name}}"],
                "context": "Menu labels",
            }
        ) == {
            "translations": [
                {"text": "Hallo {{name}}", "detectedSourceLang": "en"},
                {"text": "Fallback {{name}}", "detectedSourceLang": "en"},
            ],
        }
        assert await translation.get_usage() == {
            "characterCount": sum(map(len, original)),
            "characterLimit": float("inf"),
        }
        assert {
            "language": "de",
            "name": "German",
        } in await translation.get_supported_languages()
    assert [
        json.loads(item["messages"][0]["content"])["strings"] for item in model.requests
    ] == [
        ["Hello ⟦0⟧", "Fallback ⟦0⟧"],
        ["Hello ⟦0⟧"],
        ["Fallback ⟦0⟧"],
        ["Fallback ⟦0⟧"],
    ]
    assert all(
        request["model"] == "translator"
        and request["temperature"] == 0
        and request["maxTokens"] == 1024
        for request in model.requests
    )
    assert "English into German" in model.requests[0]["system"]
    assert "Menu labels" in model.requests[0]["system"]
    assert "Keep product names." in model.requests[0]["system"]


async def test_llm_translation_preserves_model_error_key():
    model = ModelFixture(
        "fixture",
        [
            {
                "type": "error",
                "message": "Private provider detail",
                "errorKey": "model.unavailable",
            }
        ],
    )
    provider = LlmTranslation(ai=model)
    with pytest.raises(LlmTranslationError) as caught:
        await provider.translate({"text": "Example", "targetLang": "et"})
    assert caught.value.error_key == "model.unavailable"
    assert "Private provider detail" not in str(caught.value)
