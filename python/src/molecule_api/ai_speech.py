"""App-scoped speech synthesis, transcription, translation, and stream contracts."""

from asyncio import Event
from collections.abc import AsyncIterable
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type TTSAudioFormat = Literal["mp3", "opus", "aac", "flac", "wav", "pcm"]
type AudioFormat = Literal[
    "mp3_44100_128",
    "mp3_44100_192",
    "mp3_22050_32",
    "pcm_16000",
    "pcm_22050",
    "pcm_24000",
    "pcm_44100",
    "ulaw_8000",
    "opus",
    "aac",
    "flac",
]
type TranscriptionFormat = Literal["json", "text", "srt", "verbose_json", "vtt"]
type TimestampGranularity = Literal["word", "segment", "both"]


class SynthesizeParams(TypedDict):
    input: str
    voice: NotRequired[str]
    model: NotRequired[str]
    responseFormat: NotRequired[TTSAudioFormat]
    speed: NotRequired[float]
    instructions: NotRequired[str]


class SpeechParams(TypedDict):
    text: str
    voiceId: str
    model: NotRequired[str]
    outputFormat: NotRequired[str]
    stability: NotRequired[float]
    similarityBoost: NotRequired[float]
    style: NotRequired[float]
    useSpeakerBoost: NotRequired[bool]
    speed: NotRequired[float]
    languageCode: NotRequired[str]


class SynthesizeResult(TypedDict):
    audio: bytes
    contentType: str


type SpeechResult = SynthesizeResult


class VoiceInfo(TypedDict):
    voiceId: str
    name: str
    category: NotRequired[str]
    labels: NotRequired[dict[str, str]]
    languages: NotRequired[list[str]]
    previewUrl: NotRequired[str]


class DiarizeParams(TypedDict):
    audio: bytes
    filename: NotRequired[str]
    maxSpeakers: NotRequired[int]


class TranslateParams(TypedDict):
    audio: bytes
    filename: NotRequired[str]
    model: NotRequired[str]
    prompt: NotRequired[str]
    temperature: NotRequired[float]
    responseFormat: NotRequired[TranscriptionFormat]


class TranscribeParams(TranslateParams):
    language: NotRequired[str]
    timestampGranularity: NotRequired[TimestampGranularity]
    diarize: NotRequired[bool]
    maxSpeakers: NotRequired[int]


class DiarizationSegment(TypedDict):
    start: float
    end: float
    speaker: str


class DiarizeResult(TypedDict):
    segments: list[DiarizationSegment]


class TranscriptionSegment(TypedDict):
    id: int
    start: float
    end: float
    text: str
    speaker: NotRequired[str]


class TranscriptionWord(TypedDict):
    word: str
    start: float
    end: float
    speaker: NotRequired[str]


class TranslateResult(TypedDict):
    text: str
    language: NotRequired[str]
    duration: NotRequired[float]
    segments: NotRequired[list[TranscriptionSegment]]


class TranscribeResult(TranslateResult):
    words: NotRequired[list[TranscriptionWord]]


class TranscribeStreamParams(TypedDict, total=False):
    sampleRate: int
    language: str
    model: str
    prompt: str
    diarize: bool
    signal: Event


class PartialTranscription(TypedDict):
    type: Literal["partial", "delta"]
    text: str


class FinalTranscription(TypedDict):
    type: Literal["final"]
    text: str
    words: NotRequired[list[TranscriptionWord]]


class TranscriptionTurnEnd(TypedDict):
    type: Literal["turn-end"]


class TranscriptionError(TypedDict):
    type: Literal["error"]
    message: str


type TranscriptionStreamEvent = (
    PartialTranscription
    | FinalTranscription
    | TranscriptionTurnEnd
    | TranscriptionError
)


class AISpeechConfig(TypedDict, total=False):
    apiKey: str
    defaultTTSModel: str
    defaultSTTModel: str


@runtime_checkable
class AISpeechProvider(Protocol):
    @property
    def name(self) -> str: ...


@runtime_checkable
class SpeechSynthesizer(AISpeechProvider, Protocol):
    async def synthesize(self, params: SynthesizeParams) -> SynthesizeResult: ...


@runtime_checkable
class VoiceSpeechSynthesizer(AISpeechProvider, Protocol):
    async def synthesize_speech(self, params: SpeechParams) -> SpeechResult: ...
    def synthesize_stream(self, params: SpeechParams) -> AsyncIterable[bytes]: ...
    async def list_voices(self) -> list[VoiceInfo]: ...


@runtime_checkable
class SpeechTranscriber(AISpeechProvider, Protocol):
    async def transcribe(self, params: TranscribeParams) -> TranscribeResult: ...


@runtime_checkable
class StreamingSpeechTranscriber(AISpeechProvider, Protocol):
    def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        params: TranscribeStreamParams | None = None,
    ) -> AsyncIterable[TranscriptionStreamEvent]: ...


@runtime_checkable
class SpeechTranslator(AISpeechProvider, Protocol):
    async def translate(self, params: TranslateParams) -> TranslateResult: ...


@runtime_checkable
class SpeechDiarizer(AISpeechProvider, Protocol):
    async def diarize(self, params: DiarizeParams) -> DiarizeResult: ...


class AISpeech:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AISpeechProvider) -> None:
        self.bonds.bond("ai-speech", provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded("ai-speech")

    def get_provider(self) -> AISpeechProvider | None:
        provider = self.bonds.get("ai-speech")
        if provider is None or isinstance(provider, AISpeechProvider):
            return provider
        raise TypeError("The ai-speech bond must identify its provider")

    def require_provider(self) -> AISpeechProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(
                "Bond an AI speech provider before using speech operations"
            )
        return provider
