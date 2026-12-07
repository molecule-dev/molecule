"""Model endpoint specifications and application-scoped hosting providers."""

import re
from collections.abc import Callable, Mapping
from typing import Literal, NotRequired, Protocol, TypedDict, cast, overload

from molecule_api.bond import BondRegistry

BOND_TYPE = "model-hosting"
ENDPOINT_NAME_RE = re.compile(r"[a-z][a-z0-9-]{0,48}[a-z0-9]")
type EndpointStatus = Literal[
    "deploying", "ready", "scaled-to-zero", "failed", "removed"
]


class CPU(TypedDict):
    kind: Literal["cpu"]


class GPU(TypedDict):
    kind: Literal["gpu"]
    minVramGb: float
    model: NotRequired[str]


type Accelerator = CPU | GPU


class EndpointScaling(TypedDict):
    minInstances: int
    maxInstances: int
    idleTimeoutSeconds: float
    concurrency: NotRequired[int]


class ModelEndpointSpec(TypedDict):
    name: str
    image: str
    port: int
    healthPath: str
    command: NotRequired[list[str]]
    env: NotRequired[Mapping[str, str]]
    secretEnv: NotRequired[Mapping[str, str]]
    accelerator: Accelerator
    cpu: NotRequired[float]
    memoryMb: NotRequired[int]
    region: str
    scaling: EndpointScaling
    access: Literal["private", "public"]
    serverEnforcesAuth: NotRequired[bool]


class ModelEndpoint(TypedDict):
    id: str
    name: str
    provider: str
    url: str
    status: EndpointStatus
    region: str
    accelerator: Accelerator
    scaling: EndpointScaling
    createdAt: NotRequired[str]
    error: NotRequired[str]


class ProviderCapabilities(TypedDict):
    accelerators: tuple[str, ...]
    regions: tuple[str, ...]
    scaleToZero: bool
    idleTimeoutRange: tuple[float, float]
    platformAuth: bool
    coldStartHint: NotRequired[str]


class DeployOptions(TypedDict, total=False):
    log: Callable[[str], None]
    timeoutMs: float


class ExpectedLoad(TypedDict):
    requestsPerDay: float
    busyMsPerRequest: float


class PriceBasis(TypedDict):
    item: str
    unitPrice: float
    unit: str
    source: str
    verifiedAt: str


class CostEstimate(TypedDict):
    currency: Literal["USD"]
    monthly: float
    basis: list[PriceBasis]


class ModelHostingProvider(Protocol):
    name: str
    capabilities: ProviderCapabilities

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint: ...
    async def get(self, endpoint_id: str) -> ModelEndpoint | None: ...
    async def list(self) -> list[ModelEndpoint]: ...
    async def scale(
        self, endpoint_id: str, scaling: EndpointScaling
    ) -> ModelEndpoint: ...
    async def remove(self, endpoint_id: str) -> None: ...
    async def auth_headers(self, endpoint_id: str) -> dict[str, str]: ...


class ModelHostingCostEstimator(Protocol):
    async def estimate(
        self, spec: ModelEndpointSpec, load: ExpectedLoad
    ) -> CostEstimate: ...


class ModelHosting:
    """Look up a default provider or select a provider by name per application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    @overload
    def set_provider(self, provider: ModelHostingProvider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: ModelHostingProvider, /) -> None: ...

    def set_provider(
        self,
        name_or_provider: str | ModelHostingProvider,
        provider: ModelHostingProvider | None = None,
        /,
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named model hosting bond requires a provider")
            self.bonds.bond(BOND_TYPE, name_or_provider, provider)
            if not self.bonds.is_bonded(BOND_TYPE):
                self.bonds.bond(BOND_TYPE, provider)
        else:
            self.bonds.bond(BOND_TYPE, name_or_provider)

    def get_provider(self) -> ModelHostingProvider | None:
        singleton = self.bonds.get(BOND_TYPE)
        if singleton is not None:
            return cast(ModelHostingProvider, singleton)
        providers = self.get_all_providers()
        return next(iter(providers.values())) if len(providers) == 1 else None

    def get_provider_by_name(self, name: str) -> ModelHostingProvider | None:
        return cast(ModelHostingProvider | None, self.bonds.get(BOND_TYPE, name))

    def get_all_providers(self) -> dict[str, ModelHostingProvider]:
        return cast(
            dict[str, ModelHostingProvider], dict(self.bonds.get_all(BOND_TYPE))
        )

    def has_provider(self, name: str | None = None) -> bool:
        return (
            self.bonds.is_bonded(BOND_TYPE, name)
            if name
            else self.get_provider() is not None
        )

    def require_provider(self) -> ModelHostingProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(
                "Model hosting provider not configured. Bond a model-hosting provider (Cloud Run, Modal, RunPod, Koyeb or Docker) first."
            )
        return provider


def assert_deployable(
    spec: ModelEndpointSpec, capabilities: ProviderCapabilities, provider_name: str
) -> None:
    """Validate the endpoint policy and resource limits before provisioning."""

    def error(reason: str) -> ValueError:
        return ValueError(f"model-hosting ({provider_name}): {reason}")

    name = spec["name"]
    if not ENDPOINT_NAME_RE.fullmatch(name):
        raise error(
            f'name "{name}" must be 2–50 lowercase letters, digits or "-", starting with a letter'
        )
    if not spec["image"].strip():
        raise error("image is required")
    port = spec["port"]
    if type(port) is not int or not 1 <= port <= 65535:
        raise error(f"port {port} is not a valid port")
    if not spec["healthPath"].startswith("/"):
        raise error('healthPath must start with "/"')
    scaling = spec["scaling"]
    minimum, maximum = scaling["minInstances"], scaling["maxInstances"]
    if type(minimum) is not int or minimum < 0:
        raise error("scaling.minInstances must be ≥ 0")
    if type(maximum) is not int or maximum < max(1, minimum):
        raise error("scaling.maxInstances must be ≥ 1 and ≥ minInstances")
    if minimum == 0 and not capabilities["scaleToZero"]:
        raise error("this provider cannot scale to zero — set scaling.minInstances ≥ 1")
    lower, upper = capabilities["idleTimeoutRange"]
    if not lower <= scaling["idleTimeoutSeconds"] <= upper:
        raise error(
            f"scaling.idleTimeoutSeconds must be between {lower} and {upper} here"
        )
    accelerator = spec["accelerator"]
    available = capabilities["accelerators"]
    if accelerator["kind"] == "cpu" and "cpu" not in available:
        raise error("this provider has no CPU-only instances — ask for a GPU")
    if accelerator["kind"] == "gpu":
        if not accelerator["minVramGb"] > 0:
            raise error("accelerator.minVramGb must be > 0")
        if not any(item != "cpu" for item in available):
            raise error("this provider has no GPUs")
    if (
        spec["access"] == "private"
        and not capabilities["platformAuth"]
        and not spec.get("serverEnforcesAuth")
    ):
        raise error(
            'access "private" needs serverEnforcesAuth: true here — this provider has no endpoint auth of its own, so the model server must check a key you pass in secretEnv'
        )
