"""Verify the pinned Bergamot worker and its offline translation contract."""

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
