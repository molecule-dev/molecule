"""HTTP uptime checks with verified DNS, a whole-probe deadline, and response limits."""

import asyncio
import ssl
from datetime import UTC, datetime
from errno import errorcode
from math import floor
from time import monotonic

import httpcore
import httpx
from cryptography import x509
from cryptography.x509.oid import NameOID

from molecule_api.bonds.public_network import (
    PublicAddressError,
    PublicAddressResolver,
    PublicNetwork,
)
from molecule_api.uptime import (
    MAX_BODY_BYTES,
    MAX_REDIRECTS,
    ProbeObservation,
    UptimeProbeResult,
    UptimeProbeSpec,
    UptimeTlsInfo,
    derive_probe_status,
    probe_url,
    validate_probe_spec,
)

_REDIRECTS = {301, 302, 303, 307, 308}
_HEADERS = {"content-type", "server", "content-length", "location"}


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _tls(response: httpcore.Response) -> UptimeTlsInfo | None:
    stream = response.extensions.get("network_stream")
    peer = stream.get_extra_info("ssl_object") if stream is not None else None
    if not isinstance(peer, (ssl.SSLObject, ssl.SSLSocket)):
        return None
    certificate_der = peer.getpeercert(binary_form=True)
    if certificate_der is None:
        return None
    certificate = x509.load_der_x509_certificate(certificate_der)
    expiry = certificate.not_valid_after_utc
    info: UptimeTlsInfo = {
        "validTo": _iso(expiry),
        "daysRemaining": floor((expiry - datetime.now(UTC)).total_seconds() / 86_400),
    }
    subject = certificate.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    issuer = certificate.issuer.get_attributes_for_oid(NameOID.ORGANIZATION_NAME)
    if subject and isinstance(subject[0].value, str):
        info["subject"] = subject[0].value
    if issuer and isinstance(issuer[0].value, str):
        info["issuer"] = issuer[0].value
    return info


def _failure_code(error: BaseException) -> str:
    match error:
        case OSError(errno=number) if number in errorcode:
            return errorcode[number]
        case httpcore.RemoteProtocolError():
            return "ECONNRESET"
        case BaseExceptionGroup(exceptions=errors):
            return _failure_code(errors[0])
    if error.__cause__ is not None:
        return _failure_code(error.__cause__)
    return type(error).__name__


class FetchUptime:
    def __init__(
        self,
        *,
        allow_private_targets: bool = False,
        user_agent: str = "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)",
        ssl_context: ssl.SSLContext | None = None,
        resolve: PublicAddressResolver | None = None,
    ) -> None:
        self._headers = {
            "User-Agent": user_agent,
            "Accept": "*/*",
            "Connection": "close",
        }
        self._pool = httpcore.AsyncConnectionPool(
            network_backend=None if allow_private_targets else PublicNetwork(resolve),
            ssl_context=ssl_context,
            max_keepalive_connections=0,
        )

    async def close(self) -> None:
        await self._pool.aclose()

    async def probe(self, spec: UptimeProbeSpec) -> UptimeProbeResult:
        options = validate_probe_spec(spec)
        current = probe_url(options["url"])
        started = monotonic()
        result: UptimeProbeResult = {
            "url": options["url"],
            "method": options["method"],
            "status": "down",
            "checkedAt": "",
        }
        redirects = 0
        timeout = options["timeoutMs"]
        reading_body = False
        try:
            async with asyncio.timeout(timeout / 1000):
                while True:
                    async with self._pool.stream(
                        result["method"], str(current), headers=self._headers
                    ) as response:
                        headers = httpx.Headers(response.headers)
                        location = headers.get("location")
                        if (
                            response.status in _REDIRECTS
                            and location
                            and redirects < MAX_REDIRECTS
                        ):
                            try:
                                target = current.join(location)
                                if target.scheme not in {"http", "https"}:
                                    result["message"] = (
                                        f"Redirect to a non-http(s) URL ({target.scheme}:) — refused."
                                    )
                                    break
                                destination = probe_url(str(target))
                            except (httpx.InvalidURL, ValueError):
                                result["message"] = "Redirect to an invalid URL — refused."
                                break
                            current = destination
                            redirects += 1
                            result["finalUrl"], result["redirects"] = (
                                str(current),
                                redirects,
                            )
                            if response.status == 303:
                                result["method"] = "GET"
                            continue

                        tls = _tls(response) if current.scheme == "https" else None
                        body = bytearray()
                        reading_body = True
                        async for chunk in response.aiter_stream():
                            body.extend(chunk[: MAX_BODY_BYTES - len(body)])
                            if len(body) == MAX_BODY_BYTES:
                                break
                        reading_body = False
                        if tls is not None:
                            result["tls"] = tls
                        latency = floor((monotonic() - started) * 1000)
                        observation: ProbeObservation = {
                            "httpStatus": response.status,
                            "latencyMs": latency,
                        }
                        if "expectText" in options:
                            matched = options["expectText"] in body.decode(
                                "utf-8", errors="replace"
                            )
                            observation["expectTextMatched"] = result[
                                "expectTextMatched"
                            ] = matched
                        echoed = {
                            key: value
                            for key, value in headers.items()
                            if key in _HEADERS
                        }
                        if echoed:
                            result["headers"] = echoed
                        result["httpStatus"] = response.status
                        result["latencyMs"] = latency
                        result["bodyBytesRead"] = len(body)
                        result["redirects"] = redirects
                        verdict = derive_probe_status(observation, options)
                        result["status"] = verdict["status"]
                        if "message" in verdict:
                            result["message"] = verdict["message"]
                        break
        except (TimeoutError, httpcore.TimeoutException):
            result["message"] = f"Timed out after {timeout}ms."
        except PublicAddressError:
            result["message"] = (
                f'"{current.host}" does not resolve to a public address — refused.'
            )
        except (httpcore.NetworkError, httpcore.ProtocolError, OSError) as error:
            reason = _failure_code(error)
            result["message"] = (
                f"Response body failed to read: {reason}" if reading_body else reason
            )
        result["checkedAt"] = _iso(datetime.now(UTC))
        return result
