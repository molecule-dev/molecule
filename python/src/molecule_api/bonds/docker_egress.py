"""Verify outbound and host-bound firewall rules for a local Docker subnet."""

import asyncio
import ipaddress
import json
import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from secrets import randbelow
from uuid import uuid4

from molecule_api.bonds.docker_sandbox_engine import (
    DockerSandboxError,
    SandboxDockerEngine,
)
from molecule_api.code_sandbox import EgressVerdict

_LOG = logging.getLogger(__name__)
_REMEDIATION = "Apply the host default-deny for the sandbox subnet (scripts/provision-egress-firewall.sh), then re-check."
_PROBE = """
const net = require('node:net');
const [targets, timeout] = JSON.parse(process.argv[1]);
const probes = targets.map(({host, port}) => new Promise(resolve => {
  const socket = net.connect({host, port});
  const finish = result => { socket.destroy(); resolve(result); };
  socket.once('connect', () => finish(true));
  socket.once('error', () => finish(false));
  socket.setTimeout(timeout, () => finish(false));
}));
Promise.all(probes).then(connected => { process.exitCode = connected.some(Boolean) ? 9 : 0; });
"""
_LISTENER = """
const net = require('node:net');
const [address, port, timeout] = JSON.parse(process.argv[1]);
const listener = net.createServer(socket => { socket.destroy(); });
listener.once('error', () => process.exit(40));
listener.listen(port, address, () => process.stdout.write('MOLECULE_LISTENER_READY\\n'));
setTimeout(() => listener.close(), timeout);
"""


def _integer(name: str, fallback: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.getenv(name, str(fallback)))
    except ValueError:
        value = fallback
    return max(minimum, min(maximum, value))


def _targets() -> list[dict[str, str | int]]:
    targets = []
    raw = os.getenv("SANDBOX_EGRESS_PROBE_TARGETS", "1.1.1.1:443,8.8.8.8:443")
    for entry in raw.split(","):
        host, _, port_text = entry.strip().rpartition(":")
        try:
            address = str(ipaddress.IPv4Address(host))
            port = int(port_text)
        except ValueError:
            continue
        if 1 <= port <= 65535:
            targets.append({"host": address, "port": port})
    return targets


async def _gateway(engine: SandboxDockerEngine, network: str) -> str | None:
    try:
        network_info = await engine.json(
            "GET", f"/networks/{network}", "inspect sandbox gateway"
        )
    except DockerSandboxError:
        return None
    for subnet in (network_info.get("IPAM") or {}).get("Config") or ():
        try:
            return str(ipaddress.IPv4Address(subnet.get("Gateway", "")))
        except ValueError:
            continue
    return None


@asynccontextmanager
async def _probe_container(
    engine: SandboxDockerEngine,
    image: str,
    network: str,
    script: str,
    parameters: list[object],
) -> AsyncIterator[str]:
    name = f"molecule-egress-fixture-{uuid4().hex}"
    try:
        container = await engine.json(
            "POST",
            "/containers/create",
            "create temporary egress probe",
            params={"name": name},
            body={
                "Image": image,
                "Cmd": ["node", "-e", script, json.dumps(parameters)],
                "Tty": True,
                "Labels": {"molecule.sandbox.egress-probe": "true"},
                "Env": [
                    "HTTP_PROXY=",
                    "HTTPS_PROXY=",
                    "http_proxy=",
                    "https_proxy=",
                    "ALL_PROXY=",
                    "all_proxy=",
                    "NODE_OPTIONS=",
                    "NODE_USE_ENV_PROXY=",
                ],
                "HostConfig": {
                    "NetworkMode": network,
                    "CapDrop": ["ALL"],
                    "ReadonlyRootfs": True,
                    "SecurityOpt": ["no-new-privileges"],
                    "PidsLimit": 32,
                    "Memory": 128 * 1024**2,
                    "MemorySwap": 128 * 1024**2,
                },
            },
        )
        identifier = container["Id"]
        await engine.bytes(
            "POST", f"/containers/{identifier}/start", "start temporary egress probe"
        )
        yield identifier
    finally:
        try:
            await engine.bytes(
                "DELETE",
                f"/containers/{name}",
                "remove temporary egress probe",
                params={"force": "true"},
                acceptable=(404,),
            )
        except DockerSandboxError:
            _LOG.warning("Docker egress probe cleanup could not be confirmed")


async def _probe(
    engine: SandboxDockerEngine,
    image: str,
    network: str,
    targets: list[dict[str, str | int]],
    timeout: int,
) -> int | None:
    try:
        async with _probe_container(
            engine, image, network, _PROBE, [targets, timeout]
        ) as container:
            async with asyncio.timeout(timeout / 1000 + 10):
                result = await engine.json(
                    "POST", f"/containers/{container}/wait", "await egress probe"
                )
            value = result.get("StatusCode")
            return value if type(value) is int else None
    except (DockerSandboxError, TimeoutError):
        return None


async def _host_probe(
    engine: SandboxDockerEngine, image: str, network: str, timeout: int
) -> tuple[int | None, str]:
    gateway = await _gateway(engine, network)
    if gateway is None:
        return None, "could not determine the host gateway IP"
    allowed = os.getenv("SANDBOX_ALLOWED_HOST_PORTS") or ",".join(
        os.getenv(name, fallback)
        for name, fallback in (
            ("SANDBOX_EGRESS_PROXY_PORT", "3129"),
            ("SANDBOX_DB_PORT", "5432"),
            ("MINIO_PORT", "9000"),
        )
    )
    reserved = {
        int(value.strip()) for value in allowed.split(",") if value.strip().isdigit()
    }
    ports = [port for port in range(41000, 45000) if port not in reserved]
    if not ports:
        return None, "no host probe port is outside the allowed host ports"
    port = ports[randbelow(len(ports))]
    ready_ms = _integer("SANDBOX_EGRESS_LISTENER_READY_MS", 5000, 100, 30000)
    try:
        async with _probe_container(
            engine, image, "host", _LISTENER, [gateway, port, ready_ms + timeout + 8000]
        ) as listener:
            async with asyncio.timeout(ready_ms / 1000):
                while True:
                    logs = await engine.bytes(
                        "GET",
                        f"/containers/{listener}/logs",
                        "check egress listener readiness",
                        params={"stdout": "true", "stderr": "true"},
                        maximum=65536,
                    )
                    if b"MOLECULE_LISTENER_READY" in logs:
                        break
                    await asyncio.sleep(0.1)
            status = await _probe(
                engine, image, network, [{"host": gateway, "port": port}], timeout
            )
            return status, f"host {gateway}:{port}"
    except (DockerSandboxError, TimeoutError):
        return None, "the host-port listener did not report readiness"


async def verify_docker_egress(
    engine: SandboxDockerEngine, image: str, network: str
) -> EgressVerdict:
    targets = _targets()
    if not targets:
        return {
            "state": "inconclusive",
            "detail": "No valid literal ip:port probe targets configured.",
            "remediation": "Set SANDBOX_EGRESS_PROBE_TARGETS to comma-separated ip:port values.",
        }
    timeout = _integer("SANDBOX_EGRESS_PROBE_TIMEOUT_MS", 3000, 500, 15000)
    outbound = await _probe(engine, image, network, targets, timeout)
    if outbound == 9:
        return {
            "state": "open",
            "detail": f"A container on {network} reached an outbound TCP target.",
            "remediation": _REMEDIATION,
        }
    inbound, witness = await _host_probe(engine, image, network, timeout)
    if inbound == 9:
        return {
            "state": "open",
            "detail": f"A container on {network} reached {witness} outside the allowed host ports.",
            "remediation": _REMEDIATION,
        }
    if outbound == 0 and inbound == 0:
        return {
            "state": "filtered",
            "detail": f"Both legs denied: outbound TCP attempts failed and {witness} was unreachable.",
        }
    return {
        "state": "inconclusive",
        "detail": f"Egress verification was incomplete: {witness}.",
        "remediation": _REMEDIATION,
    }
