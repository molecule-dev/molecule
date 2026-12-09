"""Match terminal and JSONL parsing against the source project's fixtures."""

import json
from pathlib import Path

import pytest

from molecule_api.bonds.claude_code_transcript import ClaudeCodeTranscript

FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "packages/api/bonds/agent-transcript/claude-code/src/__tests__/fixtures"
)


def test_terminal_export_unwraps_the_original_conversation():
    reader = ClaudeCodeTranscript()
    original = (FIXTURES / "export-v2.1.281.txt").read_text()
    assert reader.detect({"text": original})
    session = reader.read({"text": original})
    assert session["format"] == "claude-code" and session["harness"] == "Claude Code"
    assert session["harnessVersion"] == "2.1.281" and session["model"] == "Haiku 4.5"
    turns = session["turns"]
    assert [turn["role"] for turn in turns] == [
        "user",
        "assistant",
        "user",
        "assistant",
    ]
    assert turns[0]["text"].startswith(
        'Reply with a markdown heading "## Why logs first"'
    )
    assert "\n" not in turns[0]["text"]
    assert turns[2]["text"].endswith(
        'change "Notes" to "Field notes". Then say: written'
    )
    assert turns[3]["text"] == "written"
    reply = turns[1]["text"].split("\n\n")
    assert reply[0] == "Why logs first"
    assert "\n" not in reply[1] and reply[1].endswith("logs tell you what did happen.")
    assert len(reply[3].split("\n")) == 2
    assert [f["kind"] for f in turns[3]["files"]] == ["create", "edit"]
    assert all(f["complete"] for f in turns[3]["files"])
    assert turns[3]["files"][1]["text"] == "# Field notes"
    assert turns[3]["files"][0]["text"].endswith(
        "This is the second sentence of my notes."
    )


def test_jsonl_preserves_markdown_and_file_writes_while_removing_meta_turns():
    reader = ClaudeCodeTranscript()
    original = (FIXTURES / "session-v2.1.281.jsonl").read_text()
    omitted = json.dumps(
        {
            "type": "user",
            "isSidechain": True,
            "uuid": "local",
            "message": {"role": "user", "content": "sidechain record"},
        }
    )
    entry = {
        "text": f'{original}\n{omitted}\n{{"type":"assistant","message":',
        "fileName": "fixture.jsonl",
    }
    assert reader.detect(entry)
    session = reader.read(entry)
    assert session["model"] == "claude-haiku-4-5-20251001"
    assert session["startedAt"].startswith("2026-09-24T")
    turns = session["turns"]
    assert [turn["role"] for turn in turns] == [
        "user",
        "assistant",
        "user",
        "assistant",
    ]
    assert turns[1]["text"].startswith("## Why logs first") and "**" in turns[1]["text"]
    assert not any(
        "local-command" in turn["text"] or "sidechain record" in turn["text"]
        for turn in turns
    )
    assert turns[3]["text"] == "written"
    assert turns[3]["files"][0]["path"].endswith("/notes.md")
    assert turns[3]["files"][1]["text"] == "# Field notes"


def test_truncated_tool_outputs_remain_incomplete_and_unknown_formats_fail():
    reader = ClaudeCodeTranscript()
    content = "❯ Capture a record\n● Write(notes.md)\n  ⎿ wrote the preview\n       1 First line\n      … +3 lines"
    (file,) = reader.read({"text": content})["turns"][1]["files"]
    assert file == {
        "path": "notes.md",
        "kind": "create",
        "text": "First line",
        "complete": False,
    }
    assert not reader.detect(
        {"text": "User: ordinary chat\nAssistant: not a harness export"}
    )
    with pytest.raises(ValueError, match="Claude Code"):
        reader.read({"text": "Unrecognized format"})
