"""Verify the pinned Bergamot worker and its offline translation contract."""

import hashlib
import json
import math
import os
from pathlib import Path

import pytest
from molecule_api.ai_translation import AITranslation
from molecule_api.bond import BondRegistry
from molecule_api.bonds.bergamot_translation import (
    BERGAMOT_NPM_PACKAGE,
    BergamotTranslation,
    BergamotTranslationError,
)


def _packages() -> str:
    directory = os.getenv("BERGAMOT_NODE_PACKAGES")
    if (
        not directory
        or not (Path(directory) / "node_modules" / BERGAMOT_NPM_PACKAGE).is_dir()
    ):
        pytest.skip("Requires the pinned public Bergamot WASM JavaScript adapter")
    return directory


async def test_bergamot_runtime_round_trip_usage_and_shutdown(tmp_path):
    provider = BergamotTranslation(node_packages=_packages(), cache_dir=tmp_path)
    registry = AITranslation(BondRegistry())
    registry.set_provider(provider)
    try:
        assert (await registry.get_usage())["characterCount"] == 0
        result = await registry.translate(
            {
                "text": ["Hello, {{name}}!", "😀"],
                "sourceLang": "en-US",
                "targetLang": "EN",
                "protect": ["{{name}}"],
            }
        )
        assert result == {
            "translations": [
                {"text": "Hello, {{name}}!", "detectedSourceLang": "en"},
                {"text": "😀", "detectedSourceLang": "en"},
            ]
        }
        usage = await registry.get_usage()
        assert usage["characterCount"] == len("Hello, {{name}}!") + 2
        assert math.isinf(usage["characterLimit"])
    finally:
        await provider.close()
    with pytest.raises(BergamotTranslationError) as error:
        await BergamotTranslation(node_packages=tmp_path / "missing").get_usage()
    assert error.value.code == "BERGAMOT_START_FAILED"


async def test_bergamot_injected_engine_and_download_contract(tmp_path):
    records = []
    assets = {}
    for source, target in (("de", "en"), ("en", "ja"), ("en", "de")):
        for role in ("model", "lex", "vocab"):
            name = f"{role}.{source}{target}.2.1"
            body = name.encode()
            assets[f"https://models.example/{name}"] = body
            records.append(
                {
                    "name": name,
                    "fromLang": source,
                    "toLang": target,
                    "fileType": role,
                    "version": "2.1",
                    "attachment": {
                        "size": len(body),
                        "hash": hashlib.sha256(body).hexdigest(),
                        "location": name,
                    },
                }
            )
    records_url = "https://settings.example/records"
    assets[records_url] = json.dumps({"data": records}).encode()
    downloads = []

    async def fetch(url, options):
        assert options == {"method": "GET", "responseType": "arraybuffer"}
        downloads.append(url)
        return {"status": 200, "data": assets[url]}

    class Engine:
        def __init__(self):
            self.calls = []
            self.closes = 0
            self.fail = False

        async def translate(self, request):
            if self.fail:
                raise RuntimeError("Private engine fixture detail")
            self.calls.append(request)
            for model in request["models"]:
                for path in model["files"].values():
                    file = Path(path)
                    name = file.name.split("-", 1)[1]
                    assert file.read_bytes() == assets[f"https://models.example/{name}"]
            if request["html"]:
                return [text.replace("Lost", "Retained") for text in request["texts"]]
            return [
                text.replace("Hello", "Hallo").replace("Lost ⟦0⟧", "Lost")
                for text in request["texts"]
            ]

        async def close(self):
            self.closes += 1

    engine = Engine()
    provider = BergamotTranslation(
        node_packages=_packages(),
        cache_dir=tmp_path,
        records_url=records_url,
        attachments_url="https://models.example/",
        engine=engine,
        fetch=fetch,
    )
    try:
        assert await provider.get_supported_languages() == [
            {"language": "de", "name": "German"},
            {"language": "en", "name": "English"},
        ]
        assert [
            item["language"]
            for item in await provider.get_supported_languages("target")
        ] == ["de", "en", "ja"]
        result = await provider.translate(
            {
                "text": ["Hello, {{name}}!", "Lost {{name}}"],
                "sourceLang": "DE",
                "targetLang": "ja",
                "protect": ["{{name}}"],
            }
        )
        assert result == {
            "translations": [
                {"text": "Hallo, {{name}}!", "detectedSourceLang": "de"},
                {"text": "Retained {{name}}", "detectedSourceLang": "de"},
            ]
        }
        assert [model["key"] for model in engine.calls[0]["models"]] == [
            "de-en@2.1",
            "en-ja@2.1",
        ]
        assert [call["html"] for call in engine.calls[:2]] == [False, True]
        assert len(engine.calls[1]["texts"]) == 1
        markup = {"text": "<b>Lost</b>", "targetLang": "de", "tagHandling": "html"}
        assert await provider.translate(markup) == {
            "translations": [{"text": "<b>Retained</b>", "detectedSourceLang": "en"}]
        }
        assert [model["key"] for model in engine.calls[-1]["models"]] == ["en-de@2.1"]
        assert (await provider.get_usage())["characterCount"] == len(
            "Hello, {{name}}!Lost {{name}}<b>Lost</b>"
        )
        with pytest.raises(BergamotTranslationError) as unsupported:
            await provider.translate(
                {"text": "Unsupported", "sourceLang": "de", "targetLang": "xx"}
            )
        assert (
            unsupported.value.code,
            unsupported.value.source_lang,
            unsupported.value.target_lang,
        ) == ("UNSUPPORTED_LANGUAGE_PAIR", "de", "xx")
        assert sorted(downloads) == sorted(assets)
        engine.fail = True
        with pytest.raises(BergamotTranslationError) as unavailable:
            await provider.translate(markup)
        assert unavailable.value.code == "BERGAMOT_RUNTIME_ERROR"
        assert "Private" not in str(unavailable.value)
        engine.fail = False
        assert await provider.translate(markup)
    finally:
        await provider.close()
        await provider.close()
    assert engine.closes == 1


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_BERGAMOT_LIVE") != "1",
    reason="Uses Mozilla's public model registry, pinned WASM runtime, and CPU model",
)
async def test_live_bergamot_cpu_translation_preserves_protected_literal(tmp_path):
    provider = BergamotTranslation(
        node_packages=_packages(),
        cache_dir=os.getenv("BERGAMOT_CACHE_DIR") or tmp_path,
    )
    try:
        assert any(
            language["language"] == "de"
            for language in await provider.get_supported_languages("target")
        )
        source = "Hello, {{name}}!"
        result = await provider.translate(
            {
                "text": source,
                "sourceLang": "en",
                "targetLang": "de",
                "protect": ["{{name}}"],
            }
        )
        translated = result["translations"][0]
        assert translated["detectedSourceLang"] == "en"
        assert translated["text"] != source and "{{name}}" in translated["text"]
        assert (await provider.get_usage())["characterCount"] == len(source)
    finally:
        await provider.close()
