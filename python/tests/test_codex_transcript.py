"""Match the Codex reader against the original repository's export fixtures."""

import json
from pathlib import Path

import pytest

from molecule_api.bonds.codex_transcript import (
    CodexTranscript,
    find_patches,
    writes_of_patch,
)

FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "packages/api/bonds/agent-transcript/codex/src/__tests__/fixtures"
)


def test_codex_cli_markdown_and_jsonl_exports_normalize_the_same_turns():
    reader = CodexTranscript()
    markdown = {
        "text": (FIXTURES / "export-v0.156.1.md").read_text(),
        "fileName": "export.md",
    }
    rollout = {
        "text": (FIXTURES / "rollout-v0.156.1.jsonl").read_text() + '\n{"unfinished":',
        "fileName": "rollout.jsonl",
    }
    assert reader.detect(markdown) and reader.detect(rollout)
    export = reader.read(markdown)
    log = reader.read(rollout)
    assert log["harnessVersion"] == "0.156.1" and log["harness"] == "Codex CLI"
    assert log["startedAt"] == "2026-09-24T05:48:54.289Z"
    assert log["model"] == log["turns"][1]["model"] == "gpt-6-astra"
    assert "model" not in export
    assert [turn["role"] for turn in log["turns"]] == ["user", "assistant"]
    assert [turn["text"] for turn in log["turns"]] == [
        turn["text"] for turn in export["turns"]
    ]
    assert "## Why logs first" in export["turns"][1]["text"]
    assert not any("environment_context" in turn["text"] for turn in log["turns"])
    assert all(entry["complete"] for entry in log["turns"][1]["files"])
    assert [entry["text"] for entry in log["turns"][1]["files"]] == [
        entry["text"] for entry in export["turns"][1]["files"]
    ]
    assert log["turns"][1]["files"][1]["text"] == "# Field notes"
    assert len(export["turns"][1]["files"]) == 2


def test_codex_detects_its_own_formats_and_extracts_added_and_updated_lines():
    reader = CodexTranscript()
    assert not reader.detect({"text": "# Notes\n\n## User\n\nHi"})
    assert not reader.detect({"text": '{"type":"user","text":"Hi"}'})
    with pytest.raises(ValueError, match="Codex CLI"):
        reader.read({"text": "unrecognized"})
    patch = """*** Begin Patch
*** Add File: new.md
+Example
*** Update File: renamed.md
*** Move to: after.md
@@
-Old
+New
*** Delete File: stale.md
*** End Patch"""
    assert find_patches(patch) == [patch]
    assert find_patches(json.dumps({"input": patch})) == [patch]
    assert find_patches(f"text(await tools.apply_patch({json.dumps(patch)}))") == [
        patch
    ]
    assert writes_of_patch(patch) == [
        {"path": "new.md", "kind": "create", "text": "Example", "complete": True},
        {"path": "renamed.md", "kind": "edit", "text": "New", "complete": True},
    ]
