"""Verify API-level AI registration and language-model translation."""

import json
import os
import shutil
import subprocess
from pathlib import Path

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


async def test_llm_translation_splits_batches_and_reports_the_last_attempt():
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
                {"text": "still missing", "detectedSourceLang": "en"},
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
        and "temperature" not in request
        and request["maxTokens"] == 1024
        for request in model.requests
    )
    assert "English into German" in model.requests[0]["system"]
    assert "Menu labels" in model.requests[0]["system"]
    assert "Keep product names." in model.requests[0]["system"]


async def test_llm_translation_keeps_explicit_zero_temperature():
    model = ModelFixture("fixture", [["Hallo"]])
    translation = LlmTranslation(ai=model, temperature=0)
    await translation.translate({"text": "Hello", "targetLang": "de"})
    assert model.requests[0]["temperature"] == 0


@pytest.fixture
def llm_translation_reference():
    node, oracle = (
        shutil.which("node"),
        os.getenv("MOLECULE_TEST_LLM_TRANSLATION_JS_DIR"),
    )
    if node is None or not oracle:
        pytest.skip("The pinned LLM translation adapter is unavailable")
    params = [
        {
            "text": ["Hello {{name}} 🙂", "Dropped {{name}}", "Malformed {{name}}"],
            "targetLang": "PT-BR",
            "sourceLang": "EN",
            "protect": ["{{name}}"],
            "context": "Localization keys",
        },
        {
            "text": "Prefer ⟦7⟧ and {{name}}",
            "targetLang": "ZH-HANT",
            "protect": ["{{name}}"],
        },
        {"text": [], "targetLang": "de"},
    ]
    responses = [
        ["T ⟦0⟧", "dropped", "⟦0⟧ ⟦0⟧"],
        ["first candidate"],
        ["last candidate"],
        "invalid JSON",
        "invalid again",
        ["保持 ⟦0⟧"],
    ]
    package = Path(oracle) / "node_modules/@molecule/api-ai-translation-llm"
    completed = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { params, responses } = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(`${process.argv[1]}/dist/index.js`);
const requests = [];
const ai = { async *chat(request) {
  requests.push(request);
  if (!responses.length) throw new Error('Unexpected model call');
  const response = responses.shift();
  const text = typeof response === 'string' ? response : JSON.stringify({ translations: response });
  yield { type: 'keep_alive' };
  yield { type: 'text', content: text.slice(0, 8) };
  yield { type: 'text', content: text.slice(8) };
}};
const provider = createProvider({ ai, model: 'translator', batchSize: 3, temperature: 0.2, instructions: 'Keep product names.' });
const results = [];
for (const fixture of params) results.push(await provider.translate(fixture));
const usage = await provider.getUsage();
console.log(JSON.stringify({ requests, results, languages: await provider.getSupportedLanguages('target'), count: usage.characterCount }));
""",
            package.as_uri(),
        ],
        input=json.dumps({"params": params, "responses": responses}),
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    return params, responses, json.loads(completed.stdout)


async def test_llm_matches_published_batch_and_prompt_contract(
    llm_translation_reference,
):
    params, responses, expected = llm_translation_reference
    model = ModelFixture("fixture", responses)
    translation = LlmTranslation(
        ai=model,
        model="translator",
        batch_size=3,
        temperature=0.2,
        instructions="Keep product names.",
    )
    assert [await translation.translate(fixture) for fixture in params] == expected[
        "results"
    ]
    assert model.requests == expected["requests"]
    assert await translation.get_supported_languages("target") == expected["languages"]
    assert await translation.get_usage() == {
        "characterCount": expected["count"],
        "characterLimit": float("inf"),
    }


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
