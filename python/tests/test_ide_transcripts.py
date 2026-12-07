"""Compare the IDE transcript readers with the original TypeScript providers."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.bonds.cursor_transcript import CursorTranscript
from molecule_api.bonds.molecule_ide_transcript import MoleculeIdeTranscript

_SOURCE = Path(__file__).resolve().parents[2] / "packages/api/bonds/agent-transcript"


@pytest.mark.parametrize(
    ("reader", "filename"),
    [
        (CursorTranscript(), "cursor_log_notes.md"),
        (CursorTranscript(), "cursor_zh_locale.md"),
        (MoleculeIdeTranscript(), "conversation.json"),
    ],
)
def test_original_ide_transcript_fixture(reader, filename):
    node = shutil.which("node")
    source = _SOURCE / reader.format / "src"
    fixture = source / "__tests__/fixtures" / filename
    if node is None or not fixture.is_file():
        pytest.skip(
            "Node and the original transcript fixture are required for interoperability"
        )
    inp = {"text": fixture.read_text(encoding="utf-8"), "fileName": filename}
    script = """
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('./') && specifier.endsWith('.js')) {
    specifier = specifier.replace(/\\.js$/, '.ts');
  }
  return next(specifier, context);
}});
const { provider } = await import(process.argv[1]);
const input = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(provider.read(input)));
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", script, (source / "provider.ts").as_uri()],
        input=json.dumps(inp),
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    assert reader.detect(inp)
    assert reader.read(inp) == json.loads(result.stdout)


def test_cursor_rejects_generic_markdown_and_merges_consecutive_turns():
    reader = CursorTranscript()
    generic_chat = {"text": "# Chat\n\n**User**\n\nHi", "fileName": "example.md"}
    assert not reader.detect(generic_chat)
    with pytest.raises(ValueError, match=r"Not a Cursor transcript \(example\.md\)"):
        reader.read(generic_chat)
    sample = {
        "text": "# Title\r_Exported on 2026-10-01 from Cursor_\r"
        "**User**\rFirst\r---\r**User**\rSecond\r---\r**Cursor**\r"
        "## Reply\r\r---\r\rText.\r"
    }
    assert reader.read(sample) == {
        "format": "cursor",
        "harness": "Cursor",
        "turns": [
            {"role": "user", "text": "First\n\nSecond", "files": []},
            {"role": "assistant", "text": "## Reply\n\n---\n\nText.", "files": []},
        ],
    }


def test_molecule_ide_identifies_bare_messages_and_omits_platform_rows():
    reader = MoleculeIdeTranscript()
    generic_chat = {"text": '{"messages":[{"role":"user","content":"Hi"}]}'}
    assert not reader.detect(generic_chat)
    with pytest.raises(ValueError, match="Not a Molecule IDE conversation"):
        reader.read(generic_chat)
    sample = {
        "text": json.dumps(
            [
                {
                    "role": "user",
                    "content": "A real prompt.",
                    "timestamp": "2026-10-01T18:00:00Z",
                },
                {"role": "user", "content": "[auto-continue] System task."},
                {"role": "user", "content": "Hidden text.", "hidden": True},
                {"role": "assistant", "model": "model-a", "content": "Started."},
                {"role": "system", "content": "Platform notification."},
                {
                    "role": "assistant",
                    "model": "model-b",
                    "toolCalls": [
                        {
                            "name": "write_file",
                            "input": {
                                "path": "page.md",
                                "content": "[elided 20 chars; the file is on disk]",
                            },
                        },
                        {
                            "name": "edit_file",
                            "input": {"path": "page.md", "new_string": "New section."},
                        },
                    ],
                },
            ]
        )
    }
    assert reader.detect(sample)
    session = reader.read(sample)
    assert "model" not in session
    assert session["startedAt"] == "2026-10-01T18:00:00Z"
    assert [turn["role"] for turn in session["turns"]] == ["user", "assistant"]
    assistant = session["turns"][1]
    assert assistant["model"] == "model-a"
    assert assistant["files"] == [
        {"path": "page.md", "kind": "create", "text": "", "complete": False},
        {"path": "page.md", "kind": "edit", "text": "New section.", "complete": True},
    ]
