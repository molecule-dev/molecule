"""Provider contract for asynchronous AI video generation."""

from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-video-generation"
type VideoJobState = Literal["pending", "processing", "completed", "failed"]
type VideoCameraMotion = Literal[
    "dolly_in",
    "dolly_out",
    "dolly_left",
    "dolly_right",
    "jib_up",
    "jib_down",
    "static",
    "focus_shift",
]


class VideoGenerateParams(TypedDict):
    prompt: str
    negativePrompt: NotRequired[str]
    image: NotRequired[bytes | str]
    model: NotRequired[str]
    width: NotRequired[float]
    height: NotRequired[float]
    resolution: NotRequired[str]
    fps: NotRequired[float]
    durationSeconds: NotRequired[float]
    generateAudio: NotRequired[bool]
    seed: NotRequired[float]
    steps: NotRequired[float]
    guidanceScale: NotRequired[float]
    cameraMotion: NotRequired[VideoCameraMotion]


class VideoJob(TypedDict):
    id: str
    model: str
    createdAt: NotRequired[str]


class VideoJobResult(TypedDict, total=False):
    url: str
    data: bytes
    expiresAt: str
    mimeType: str
    durationSeconds: float
    seed: float


class VideoJobError(TypedDict):
    message: str
    type: NotRequired[str]


class VideoJobStatus(TypedDict):
    id: str
    status: VideoJobState
    model: NotRequired[str]
    createdAt: NotRequired[str]
    completedAt: NotRequired[str]
    result: NotRequired[VideoJobResult]
    error: NotRequired[VideoJobError]


class VideoUpscaleParams(TypedDict):
    video: bytes | str
    factor: NotRequired[float]
    prompt: NotRequired[str]


@runtime_checkable
class AIVideoGenerationProvider(Protocol):
    name: str

    async def generate(self, params: VideoGenerateParams) -> VideoJob: ...
    async def get_status(self, job_id: str) -> VideoJobStatus: ...


@runtime_checkable
class VideoUpscaleProvider(AIVideoGenerationProvider, Protocol):
    async def upscale(self, params: VideoUpscaleParams) -> VideoJob: ...


class AIVideoGeneration:
    """Resolve the current application's video generation provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: AIVideoGenerationProvider) -> None:
        self._bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AIVideoGenerationProvider | None:
        return self.require_provider() if self.has_provider() else None

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(BOND_TYPE)

    def require_provider(self) -> AIVideoGenerationProvider:
        return self._bonds.require(BOND_TYPE, as_type=AIVideoGenerationProvider)
