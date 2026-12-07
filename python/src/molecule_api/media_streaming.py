"""Application-scoped streaming, playlists, and video transcoding contract."""

from collections.abc import Sequence
from os import PathLike
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type StreamProtocol = Literal["hls", "dash"]
type StreamStatus = Literal["pending", "processing", "ready", "error"]
type MediaInput = bytes | str | PathLike[str]
_BOND = "media-streaming"


class StreamSegment(TypedDict):
    index: int
    duration: float
    uri: str


class StreamOptions(TypedDict, total=False):
    segmentDuration: float
    protocol: StreamProtocol
    outputPath: str


class StreamManifest(TypedDict):
    id: str
    protocol: StreamProtocol
    manifestUri: str
    duration: float
    segments: list[StreamSegment]


class TranscodeProfile(TypedDict):
    name: str
    width: int
    height: int
    videoBitrate: int
    audioBitrate: int
    codec: NotRequired[str]


class TranscodeVariant(TypedDict):
    profile: str
    uri: str
    width: int
    height: int
    bitrate: int


class TranscodeResult(TypedDict):
    id: str
    masterManifestUri: str
    variants: list[TranscodeVariant]


class StreamingConfig(TypedDict, total=False):
    segmentDuration: float
    protocol: StreamProtocol
    outputBasePath: str


@runtime_checkable
class StreamingProvider(Protocol):
    async def create_stream(
        self, source: MediaInput, options: StreamOptions | None = None
    ) -> StreamManifest: ...

    async def transcode(
        self, source: MediaInput, profiles: Sequence[TranscodeProfile]
    ) -> TranscodeResult: ...

    def generate_manifest(
        self, segments: Sequence[StreamSegment], options: StreamOptions | None = None
    ) -> str: ...

    async def get_segment(self, stream_id: str, segment_index: int) -> bytes: ...


class MediaStreaming:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: StreamingProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> StreamingProvider:
        try:
            provider: object = self._bonds.require(_BOND)
        except LookupError as error:
            raise LookupError("Media streaming provider is not configured.") from error
        if not isinstance(provider, StreamingProvider):
            raise TypeError(
                "The media streaming bond must implement StreamingProvider."
            )
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def create_stream(
        self, source: MediaInput, options: StreamOptions | None = None
    ) -> StreamManifest:
        return await self.get_provider().create_stream(source, options)

    async def transcode(
        self, source: MediaInput, profiles: Sequence[TranscodeProfile]
    ) -> TranscodeResult:
        return await self.get_provider().transcode(source, profiles)

    def generate_manifest(
        self, segments: Sequence[StreamSegment], options: StreamOptions | None = None
    ) -> str:
        return self.get_provider().generate_manifest(segments, options)

    async def get_segment(self, stream_id: str, segment_index: int) -> bytes:
        return await self.get_provider().get_segment(stream_id, segment_index)
