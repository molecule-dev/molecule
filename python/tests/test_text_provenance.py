"""Exercise transcript parsing and attribution against portable contract examples."""

import pytest

from molecule_api.agent_transcript import AgentTranscripts
from molecule_api.bond import BondRegistry
from molecule_api.bonds.markdown_chat_transcript import MarkdownChatTranscript
from molecule_api.bonds.overlap_provenance import OverlapProvenance, shingles, words
from molecule_api.text_provenance import TextProvenance


@pytest.mark.parametrize("style", ["heading", "bold", "plain"])
def test_markdown_reader_matches_each_supported_style(style):
    templates = {"heading": "## {}\n", "bold": "**{}:** ", "plain": "{}: "}
    marker = templates[style].format
    conversation = "\r\n".join(
        [
            "Export heading",
            marker("User") + "Hello there",
            "---",
            marker("Claude") + "Reply starts",
            "```md",
            marker("User") + "example marker",
            "```",
            marker("Assistant") + "Second paragraph",
            marker("User") + "Goodbye",
        ]
    )
    readers = AgentTranscripts(BondRegistry())
    assert not readers.has_provider()
    with pytest.raises(LookupError):
        readers.read_transcript({"text": conversation})
    readers.set_provider(MarkdownChatTranscript())
    assert readers.can_read_transcript({"text": conversation})
    session = readers.read_transcript({"text": conversation, "fileName": "sample.md"})
    assert session["format"] == "markdown-chat"
    turns = session["turns"]
    assert [turn["role"] for turn in turns] == ["user", "assistant", "user"]
    assert turns[0]["text"] == "Hello there"
    assert "example marker" in turns[1]["text"]
    assert turns[1]["text"].endswith("Second paragraph")
    assert turns[2]["files"] == []


def test_markdown_reader_rejects_partial_and_mixed_marker_styles():
    reader = MarkdownChatTranscript()
    assert not reader.detect({"text": "## User\nHello\nAssistant: Hi"})
    assert not reader.detect({"text": "User: Hi\n~~~\nAssistant: In a fence\n~~~"})
    with pytest.raises(ValueError, match="markers"):
        reader.read({"text": "Assistant: Just a single speaker"})


def test_provenance_matches_files_and_attributes_to_the_latest_tied_turn():
    session = {
        "format": "fixture",
        "harness": "Test Transcript",
        "model": "default-model",
        "turns": [
            {"role": "user", "text": "shared three words", "files": []},
            {
                "role": "assistant",
                "text": "One two THREE four. Shared three words.",
                "files": [
                    {
                        "path": "chapter.md",
                        "kind": "create",
                        "complete": True,
                        "text": "Alpha beta gamma delta.",
                    }
                ],
            },
            {"role": "user", "text": "Revise the draft.", "files": []},
            {
                "role": "assistant",
                "text": "One two three four",
                "model": "revision-model",
                "files": [],
            },
        ],
    }
    document = [
        "One [two](https://example.test) three **four** revised ending",
        "Alpha beta",
        "shared three words",
        "",
    ]
    service = TextProvenance(BondRegistry())
    assert not service.has_provider()
    service.set_provider(OverlapProvenance())
    result = service.attribute_text({"paragraphs": document, "sessions": [session]})
    assert result["paragraphs"] == [
        {
            "index": 0,
            "origin": "ai",
            "words": 6,
            "aiWords": 4,
            "source": {"session": 0, "turn": 3},
            "prompt": "Revise the draft.",
            "model": "revision-model",
        },
        {
            "index": 1,
            "origin": "ai",
            "words": 2,
            "aiWords": 2,
            "source": {"session": 0, "turn": 1},
            "prompt": "shared three words",
            "model": "default-model",
        },
        {"index": 2, "origin": "human", "words": 3, "aiWords": 0},
        {"index": 3, "origin": "human", "words": 0, "aiWords": 0},
    ]
    assert (result["words"], result["aiWords"], result["aiShare"]) == (11, 8, 8 / 11)
    assert result["prompts"] == ["Revise the draft.", "shared three words"]
    strict = service.attribute_text(
        {"paragraphs": document, "sessions": [session], "options": {"minAiShare": 1}}
    )
    assert (
        strict["paragraphs"][0]["origin"] == "human"
        and strict["paragraphs"][0]["aiWords"] == 4
    )
    assert (
        service.attribute_text({"paragraphs": ["hello"], "sessions": []})["aiWords"]
        == 0
    )
    assert words(
        "Ｗｅ [ate berries](https://example.test) bis_2 https://hide.test"
    ) == ["we", "ate", "berries", "bis", "2"]
    assert shingles(["one", "two", "three", "four"]) == [
        "one two three",
        "two three four",
    ]
