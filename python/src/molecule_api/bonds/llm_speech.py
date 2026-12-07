"""Speech transcription from an app's audio-capable chat model."""

import re
from base64 import b64encode

from molecule_api.ai import AI, AIProvider, ChatParams
from molecule_api.ai_speech import (
    TranscribeParams,
    TranscribeResult,
    TranscriptionSegment,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.speech_transports import SpeechServiceError

_MEDIA_TYPES = {
    "wav": "audio/wav",
    "mp3": "audio/mpeg",
    "mpga": "audio/mpeg",
    "mpeg": "audio/mpeg",
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "aac": "audio/aac",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/ogg",
    "webm": "audio/webm",
    "flac": "audio/flac",
}
_SPEAKER = re.compile(r"^\**\s*speaker[_\s-]?([0-9]+)\s*\**\s*:\s*(.*)$", re.IGNORECASE)
_FENCE = re.compile(r"^```[A-Za-z]*\n(.*?)\n```$", re.DOTALL)
_TRANSCRIPTION = """You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.
- Output only the transcript: no commentary, no markdown fences, no preamble.
- Transcribe in the language spoken; do not translate, summarize or correct the speaker.
- Inaudible words become a single "?" each — never guess a plausible word.
- If the audio contains no speech, return an empty response."""
_DIARIZATION = (
    '- Label who is speaking: start every line with "speaker_<n>: " where speakers are numbered '
    "0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes."
)


def audio_media_type(filename: str | None) -> str:
    extension = filename.rsplit(".", 1)[-1].lower() if filename else ""
    return _MEDIA_TYPES.get(extension, "audio/wav")


def parse_speaker_lines(transcript: str) -> TranscribeResult | None:
    segments: list[TranscriptionSegment] = []
    for line in transcript.splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        match = _SPEAKER.fullmatch(trimmed)
        if match:
            segments.append(
                {
                    "id": len(segments),
                    "start": 0,
                    "end": 0,
                    "text": match[2].strip(),
                    "speaker": f"speaker_{int(match[1])}",
                }
            )
        elif segments:
            segments[-1]["text"] += f" {trimmed}"
        else:
            segments.append({"id": 0, "start": 0, "end": 0, "text": trimmed})
    if not any("speaker" in segment for segment in segments):
        return None
    return {
        "segments": segments,
        "text": "\n".join(segment["text"] for segment in segments),
    }


class LlmSpeech:
    name = "llm"

    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai: AIProvider | None = None,
        model: str | None = None,
        language: str | None = None,
        instructions: str | None = None,
        max_output_tokens: int | None = None,
    ) -> None:
        self._bonds, self._ai = bonds, ai
        self._model, self._language = model, language
        self._instructions, self._max_output_tokens = instructions, max_output_tokens

    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def transcribe(self, params: TranscribeParams) -> TranscribeResult:
        if params.get("responseFormat") in {"srt", "vtt"}:
            raise ValueError(
                "The LLM speech provider cannot produce subtitles without timings"
            )
        provider = self._ai
        if provider is None:
            if self._bonds is None:
                raise LookupError("A bond registry is required for model-backed speech")
            provider = AI(self._bonds).require_provider()
        language = params.get("language", self._language)
        user = "Transcribe this audio."
        if language:
            user += f' The speech is expected to be in "{language}".'
        if context := params.get("prompt"):
            user += f" Context and spellings to expect: {context}"
        system = [_TRANSCRIPTION]
        if params.get("diarize"):
            system.append(_DIARIZATION)
            if max_speakers := params.get("maxSpeakers"):
                system.append(f"- There are at most {max_speakers} speakers.")
        if self._instructions:
            system.append(f"- {self._instructions}")
        audio = params["audio"]
        cap = self._max_output_tokens
        if cap is None:
            cap = max(1024, min(32_000, (len(audio) + 63) // 64))
        chat: ChatParams = {
            "system": "\n".join(system),
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "audio",
                            "mediaType": audio_media_type(params.get("filename")),
                            "data": b64encode(audio).decode("ascii"),
                        },
                        {"type": "text", "text": user},
                    ],
                }
            ],
            "maxTokens": cap,
        }
        if model := params.get("model", self._model):
            chat["model"] = model
        if "temperature" in params:
            chat["temperature"] = params["temperature"]
        fragments = []
        async for event in provider.chat(chat):
            if event["type"] == "text":
                fragments.append(event["content"])
            elif event["type"] == "error":
                raise SpeechServiceError("The transcription model returned an error")
        text = "".join(fragments).strip()
        if fenced := _FENCE.match(text):
            text = fenced[1]
        parsed = parse_speaker_lines(text) if params.get("diarize") else None
        result: TranscribeResult = parsed or {"text": text}
        if language:
            result["language"] = language
        return result
