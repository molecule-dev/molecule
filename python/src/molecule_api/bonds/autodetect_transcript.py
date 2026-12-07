"""Choose the first transcript reader that recognizes the input."""

from collections.abc import Sequence

from molecule_api.agent_transcript import (
    AgentSession,
    AgentTranscriptReader,
    TranscriptInput,
)
from molecule_api.bonds.aider_transcript import AiderTranscript
from molecule_api.bonds.claude_code_transcript import ClaudeCodeTranscript
from molecule_api.bonds.cline_transcript import ClineTranscript
from molecule_api.bonds.codex_transcript import CodexTranscript
from molecule_api.bonds.copilot_chat_transcript import CopilotChatTranscript
from molecule_api.bonds.cursor_transcript import CursorTranscript
from molecule_api.bonds.gemini_cli_transcript import GeminiCliTranscript
from molecule_api.bonds.markdown_chat_transcript import MarkdownChatTranscript
from molecule_api.bonds.molecule_ide_transcript import MoleculeIdeTranscript
from molecule_api.bonds.opencode_transcript import OpenCodeTranscript
from molecule_api.bonds.pi_transcript import PiTranscript

HARNESS_READERS: tuple[AgentTranscriptReader, ...] = (
    ClaudeCodeTranscript(),
    CodexTranscript(),
    MoleculeIdeTranscript(),
    GeminiCliTranscript(),
    ClineTranscript(),
    OpenCodeTranscript(),
    PiTranscript(),
    CopilotChatTranscript(),
    CursorTranscript(),
    AiderTranscript(),
)


class AutodetectTranscript:
    format = "autodetect"

    def __init__(self, readers: Sequence[AgentTranscriptReader] | None = None) -> None:
        self.readers = (
            tuple(readers)
            if readers is not None
            else (*HARNESS_READERS, MarkdownChatTranscript())
        )
        self.label = ", ".join(reader.label for reader in self.readers)

    def _pick(self, transcript: TranscriptInput) -> AgentTranscriptReader | None:
        return next(
            (reader for reader in self.readers if reader.detect(transcript)), None
        )

    def detect(self, transcript: TranscriptInput) -> bool:
        return self._pick(transcript) is not None

    def read(self, transcript: TranscriptInput) -> AgentSession:
        reader = self._pick(transcript)
        if reader is None:
            filename = transcript.get("fileName", "this file")
            raise ValueError(
                f"No transcript reader recognizes {filename}. Readers tried: {self.label}."
            )
        return reader.read(transcript)


def create_reader(readers: Sequence[AgentTranscriptReader]) -> AgentTranscriptReader:
    return AutodetectTranscript(readers)
