"""App-scoped site availability, validation, and verdict contracts."""

from collections.abc import Mapping
from types import MappingProxyType
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

import httpx

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n
from molecule_api.public_ip import (
    PublicAddress,
    ipv6_to_bytes,
    is_dialable,
    is_public_ipv4,
    is_public_ipv6,
    resolve_public_address,
)

__all__ = [
    "UPTIME_LIMITS",
    "NormalizedUptimeProbeSpec",
    "ProbeObservation",
    "PublicAddress",
    "Uptime",
    "UptimeMethod",
    "UptimeProbeResult",
    "UptimeProbeSpec",
    "UptimeProvider",
    "UptimeStatus",
    "UptimeTlsInfo",
    "UptimeVerdict",
    "derive_probe_status",
    "ipv6_to_bytes",
    "is_dialable",
    "is_public_ipv4",
    "is_public_ipv6",
    "resolve_public_address",
    "validate_probe_spec",
]

BOND_TYPE = "uptime"
MAX_BODY_BYTES = 1_000_000
MAX_REDIRECTS = 3
_MAX_URL_CHARS = 2048
_MIN_TIMEOUT_MS = 1000
_MAX_TIMEOUT_MS = 30_000
_DEFAULT_TIMEOUT_MS = 10_000
_MAX_TEXT_CHARS = 256
_DEFAULT_DEGRADED_LATENCY_MS = 2000
_MAX_DEGRADED_LATENCY_MS = 30_000

UPTIME_LIMITS = MappingProxyType(
    {
        "maxUrlChars": _MAX_URL_CHARS,
        "minTimeoutMs": _MIN_TIMEOUT_MS,
        "maxTimeoutMs": _MAX_TIMEOUT_MS,
        "defaultTimeoutMs": _DEFAULT_TIMEOUT_MS,
        "maxExpectTextChars": _MAX_TEXT_CHARS,
        "defaultDegradedLatencyMs": _DEFAULT_DEGRADED_LATENCY_MS,
        "maxDegradedLatencyMs": _MAX_DEGRADED_LATENCY_MS,
        "maxRedirects": MAX_REDIRECTS,
        "maxBodyBytes": MAX_BODY_BYTES,
    }
)

type UptimeStatus = Literal["operational", "degraded", "down"]
type UptimeMethod = Literal["GET", "HEAD"]


class UptimeProbeSpec(TypedDict):
    url: str
    method: NotRequired[UptimeMethod]
    timeoutMs: NotRequired[int]
    degradedLatencyMs: NotRequired[int]
    expectStatus: NotRequired[int]
    expectText: NotRequired[str]


class NormalizedUptimeProbeSpec(TypedDict):
    url: str
    method: UptimeMethod
    timeoutMs: int
    degradedLatencyMs: int
    expectStatus: NotRequired[int]
    expectText: NotRequired[str]


class UptimeTlsInfo(TypedDict):
    subject: NotRequired[str]
    issuer: NotRequired[str]
    validTo: str
    daysRemaining: int


class UptimeVerdict(TypedDict):
    status: UptimeStatus
    message: NotRequired[str]


class UptimeProbeResult(UptimeVerdict):
    checkedAt: str
    url: str
    method: NotRequired[UptimeMethod]
    finalUrl: NotRequired[str]
    redirects: NotRequired[int]
    httpStatus: NotRequired[int]
    latencyMs: NotRequired[int]
    tls: NotRequired[UptimeTlsInfo]
    headers: NotRequired[dict[str, str]]
    bodyBytesRead: NotRequired[int]
    expectTextMatched: NotRequired[bool]


class ProbeObservation(TypedDict, total=False):
    failure: str
    httpStatus: int
    latencyMs: int
    expectTextMatched: bool


def _integer(value: object, field: str, minimum: int, maximum: int) -> int:
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and minimum <= value <= maximum
        and value == int(value)
    ):
        return int(value)
    raise ValueError(f'"{field}" must be an integer from {minimum} to {maximum}.')


def _text_length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def probe_url(raw: str) -> httpx.URL:
    try:
        url = httpx.URL(raw)
    except httpx.InvalidURL:
        raise ValueError('"url" must be an absolute http(s) URL.') from None
    if url.scheme not in ("http", "https") or not url.host:
        raise ValueError('"url" must be an absolute http(s) URL.')
    if url.userinfo:
        raise ValueError('"url" must not include credentials.')
    return url.copy_with(fragment=None)


def validate_probe_spec(raw: object) -> NormalizedUptimeProbeSpec:
    if not isinstance(raw, Mapping):
        raise TypeError('"spec" must be an object with a "url".')
    url = raw.get("url")
    if not isinstance(url, str) or not 1 <= _text_length(url) <= _MAX_URL_CHARS:
        raise ValueError(f'"url" must be 1-{_MAX_URL_CHARS} characters.')
    probe_url(url)
    method = raw.get("method", "GET")
    if method not in ("GET", "HEAD"):
        raise ValueError('"method" must be "GET" or "HEAD".')
    result: NormalizedUptimeProbeSpec = {
        "url": url,
        "method": method,
        "timeoutMs": _integer(
            raw.get("timeoutMs", _DEFAULT_TIMEOUT_MS),
            "timeoutMs",
            _MIN_TIMEOUT_MS,
            _MAX_TIMEOUT_MS,
        ),
        "degradedLatencyMs": _DEFAULT_DEGRADED_LATENCY_MS,
    }
    if "expectStatus" in raw:
        result["expectStatus"] = _integer(raw["expectStatus"], "expectStatus", 100, 599)
    if "expectText" in raw:
        expect_text = raw["expectText"]
        if (
            not isinstance(expect_text, str)
            or not 1 <= _text_length(expect_text) <= _MAX_TEXT_CHARS
        ):
            raise ValueError(f'"expectText" must be 1-{_MAX_TEXT_CHARS} characters.')
        if method == "HEAD":
            raise ValueError(
                '"expectText" needs the body — HEAD carries none; use GET.'
            )
        result["expectText"] = expect_text
    result["degradedLatencyMs"] = _integer(
        raw.get("degradedLatencyMs", _DEFAULT_DEGRADED_LATENCY_MS),
        "degradedLatencyMs",
        0,
        _MAX_DEGRADED_LATENCY_MS,
    )
    return result


def derive_probe_status(
    observation: ProbeObservation, spec: NormalizedUptimeProbeSpec
) -> UptimeVerdict:
    if "failure" in observation:
        return {"status": "down", "message": observation["failure"]}
    code = observation.get("httpStatus")
    if code is None:
        return {"status": "down", "message": "No response arrived."}
    verdict: UptimeVerdict = {"status": "operational"}
    if "expectStatus" in spec:
        if code != spec["expectStatus"]:
            verdict = {
                "status": "down",
                "message": f'"expectStatus" wanted {spec["expectStatus"]}, got {code}.',
            }
    elif 300 <= code <= 399:
        verdict = {
            "status": "degraded",
            "message": f"Ended on a redirect status ({code}).",
        }
    elif not 200 <= code <= 299:
        verdict = {"status": "down", "message": f"HTTP {code}."}
    if "expectText" in spec and observation.get("expectTextMatched") is False:
        suffix = f" — {verdict['message']}" if "message" in verdict else ""
        return {
            "status": "down",
            "message": f'"expectText" not found in the first {MAX_BODY_BYTES} bytes{suffix}.',
        }
    latency = observation.get("latencyMs")
    threshold = spec["degradedLatencyMs"]
    if (
        verdict["status"] == "operational"
        and latency is not None
        and latency > threshold
    ):
        return {
            "status": "degraded",
            "message": f"Responded in {latency}ms (degraded threshold {threshold}ms).",
        }
    return verdict


@runtime_checkable
class UptimeProvider(Protocol):
    async def probe(self, spec: UptimeProbeSpec) -> UptimeProbeResult: ...


class Uptime:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds
        self.bonds.expect_bond(BOND_TYPE)

    def set_provider(self, provider: UptimeProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> UptimeProvider:
        try:
            return self.bonds.require(BOND_TYPE, as_type=UptimeProvider)
        except LookupError as error:
            message = I18n(self.bonds).translate(
                "uptime.error.noProvider",
                default="Uptime provider not configured. Call setProvider() first.",
            )
            raise LookupError(message) from error

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def probe(self, spec: UptimeProbeSpec) -> UptimeProbeResult:
        return await self.get_provider().probe(spec)
