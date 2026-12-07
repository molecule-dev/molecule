"""Attribute text by shared word sequences in supplied transcripts."""

import re
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from unicodedata import normalize

from molecule_api.agent_transcript import AgentSession
from molecule_api.text_provenance import (
    Attribution,
    AttributionInput,
    ParagraphAttribution,
)

SHINGLE = 3
_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_URL = re.compile(r"https?://\S+")
_WORD = re.compile(r"[^\W_]+")
type Source = tuple[int, int]


def words(text: str) -> list[str]:
    plain = _LINK.sub(r"\1", normalize("NFKC", text))
    return _WORD.findall(_URL.sub(" ", plain).lower())


def shingles(sequence: Sequence[str], size: int = SHINGLE) -> list[str]:
    if size <= 0:
        raise ValueError("The word sequence length must be positive.")
    return [
        " ".join(sequence[index : index + size])
        for index in range(len(sequence) - size + 1)
    ]


@dataclass
class _TranscriptIndex:
    ai: dict[str, set[Source]] = field(default_factory=lambda: defaultdict(set))
    user: set[str] = field(default_factory=set)
    ai_texts: list[tuple[str, Source]] = field(default_factory=list)
    user_texts: list[str] = field(default_factory=list)


def _index_sessions(sessions: Sequence[AgentSession]) -> _TranscriptIndex:
    indexed = _TranscriptIndex()
    for session_id, session in enumerate(sessions):
        for turn_id, turn in enumerate(session["turns"]):
            if turn["role"] == "user":
                if sequence := words(turn["text"]):
                    indexed.user.update(shingles(sequence))
                    indexed.user_texts.append(f" {' '.join(sequence)} ")
                continue
            source = (session_id, turn_id)
            for text in (turn["text"], *(written["text"] for written in turn["files"])):
                if sequence := words(text):
                    for shingle in shingles(sequence):
                        indexed.ai[shingle].add(source)
                    indexed.ai_texts.append((f" {' '.join(sequence)} ", source))
    return indexed


def _count_overlap(
    sequence: Sequence[str], index: _TranscriptIndex, votes: Counter[Source]
) -> int:
    if len(sequence) < SHINGLE:
        phrase = f" {' '.join(sequence)} "
        if any(phrase in text for text in index.user_texts):
            return 0
        votes.update(source for text, source in index.ai_texts if phrase in text)
        return len(sequence) if votes else 0
    ai_words: set[int] = set()
    user_words: set[int] = set()
    for start, shingle in enumerate(shingles(sequence)):
        covered = range(start, start + SHINGLE)
        if sources := index.ai.get(shingle):
            votes.update(sources)
            ai_words.update(covered)
        if shingle in index.user:
            user_words.update(covered)
    return len(ai_words - user_words)


class OverlapProvenance:
    def attribute(self, attribution: AttributionInput) -> Attribution:
        sessions = attribution["sessions"]
        index = _index_sessions(sessions)
        share = attribution.get("options", {}).get("minAiShare", 0.5)
        paragraphs = [
            self._attribute_paragraph(position, text, index, sessions, share)
            for position, text in enumerate(attribution["paragraphs"])
        ]
        total = sum(paragraph["words"] for paragraph in paragraphs)
        attributed = sum(
            paragraph["words"]
            for paragraph in paragraphs
            if paragraph["origin"] == "ai"
        )
        prompts = dict.fromkeys(
            paragraph["prompt"] for paragraph in paragraphs if paragraph.get("prompt")
        )
        return {
            "paragraphs": paragraphs,
            "words": total,
            "aiWords": attributed,
            "aiShare": attributed / total if total else 0,
            "prompts": list(prompts),
        }

    @staticmethod
    def _attribute_paragraph(
        position: int,
        text: str,
        index: _TranscriptIndex,
        sessions: Sequence[AgentSession],
        minimum: float,
    ) -> ParagraphAttribution:
        sequence = words(text)
        paragraph: ParagraphAttribution = {
            "index": position,
            "origin": "human",
            "words": len(sequence),
            "aiWords": 0,
        }
        if not sequence:
            return paragraph
        votes: Counter[Source] = Counter()
        matched = _count_overlap(sequence, index, votes)
        paragraph["aiWords"] = matched
        if not votes or matched / len(sequence) < minimum:
            return paragraph
        session_id, turn_id = max(votes, key=lambda source: (votes[source], *source))
        session = sessions[session_id]
        turns = session["turns"]
        paragraph["origin"] = "ai"
        paragraph["source"] = {"session": session_id, "turn": turn_id}
        model = turns[turn_id].get("model", session.get("model"))
        if model is not None:
            paragraph["model"] = model
        for earlier in reversed(turns[:turn_id]):
            if earlier["role"] == "user":
                paragraph["prompt"] = earlier["text"]
                break
        return paragraph
