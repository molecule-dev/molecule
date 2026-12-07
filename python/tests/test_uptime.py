"""Exercise uptime parity against the TypeScript contract and local HTTP services."""

import asyncio
import json
import shutil
import subprocess
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.fetch_uptime import FetchUptime
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.molecule_uptime import MoleculeUptime
from molecule_api.uptime import (
    Uptime,
    derive_probe_status,
    ipv6_to_bytes,
    is_public_ipv4,
    is_public_ipv6,
    resolve_public_address,
    validate_probe_spec,
)


def test_uptime_validation_and_verdicts_match_typescript():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/core/uptime/src"
    if node is None or not source.is_dir():
        pytest.skip("Node and the original TypeScript verdict code are required")
    url = "https://probe.example.test/"
    examples = [
        ({"url": url}, {"httpStatus": 204, "latencyMs": 2000}),
        ({"url": url}, {"httpStatus": 308}),
        (
            {"url": url, "expectText": "healthy"},
            {"httpStatus": 503, "expectTextMatched": False},
        ),
        ({"url": url, "expectStatus": 204}, {"httpStatus": 200}),
        (
            {"url": url, "expectStatus": 404, "degradedLatencyMs": 0},
            {"httpStatus": 404, "latencyMs": 12},
        ),
        ({"url": url, "method": "HEAD", "expectText": "healthy"}, {}),
        ({"url": url, "timeoutMs": 999}, {}),
        ({"url": url, "degradedLatencyMs": False}, {}),
        ({"url": "relative", "method": "HEAD"}, {}),
        ([], {}),
        ({"url": url}, {"failure": "fixture"}),
        ({"url": url}, {}),
    ]
    ips = [
        "8.8.8.8",
        "2001:4860:4860::8888",
        "::ffff:8.8.8.8",
        "127.0.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "224.0.0.1",
        "192.168.0.4",
        "2001:db8::5",
    ]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { deriveProbeStatus, validateProbeSpec } = await import(`${process.argv[1]}/validate.ts`);
const { isPublicIpv4, isPublicIpv6 } = await import(`${process.argv[1]}/public-ip.ts`);
const { examples, ips } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({
  results: examples.map(([raw, observation]) => {
    const result = validateProbeSpec(raw);
    return result.ok ? [result.spec, deriveProbeStatus(observation, result.spec)] : result.message;
  }),
  addresses: ips.map(ip => ip.includes(':') ? isPublicIpv6(ip) : isPublicIpv4(ip)),
}));
""",
            source.as_uri(),
        ],
        input=json.dumps({"examples": examples, "ips": ips}),
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    results = []
    for raw, observation in examples:
        try:
            spec = validate_probe_spec(raw)
        except (TypeError, ValueError) as error:
            results.append(str(error))
        else:
            results.append([spec, derive_probe_status(observation, spec)])
    assert {
        "results": results,
        "addresses": [
            is_public_ipv6(ip) if ":" in ip else is_public_ipv4(ip) for ip in ips
        ],
    } == json.loads(result.stdout)


async def test_public_resolution_refuses_local_addresses():
    assert await resolve_public_address("127.0.0.1") is None
    assert await resolve_public_address("::1") is None
    assert await resolve_public_address("8.8.8.8") == {
        "address": "8.8.8.8",
        "family": 4,
    }
    assert ipv6_to_bytes("::1") == b"\0" * 15 + b"\x01"
    assert ipv6_to_bytes("invalid") is None


@asynccontextmanager
async def _server(handler, *, tls=None):
    async def receiver(reader, writer):
        try:
            request = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = request[0].split(" ", 2)
            headers = dict(line.lower().split(": ", 1) for line in request[1:] if line)
            body = await reader.readexactly(int(headers.get("content-length", 0)))
            status, meta, content = await handler(method, path, headers, body)
            response = {
                "Content-Length": str(len(content)),
                "Connection": "close",
                **meta,
            }
            writer.write(
                (
                    f"HTTP/1.1 {status} Result\r\n"
                    + "".join(f"{key}: {value}\r\n" for key, value in response.items())
                    + "\r\n"
                ).encode()
            )
            if method != "HEAD":
                writer.write(content)
            await writer.drain()
            if path == "/slow":
                await reader.read()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()
            with suppress(ConnectionError):
                await writer.wait_closed()

    async with await asyncio.start_server(receiver, "127.0.0.1", 0, ssl=tls) as server:
        yield f"{'https' if tls else 'http'}://127.0.0.1:{server.sockets[0].getsockname()[1]}"


async def test_fetch_probe_registry_redirects_body_cap_tls_and_timeout(loopback_tls):
    requests = []

    async def route(method, path, headers, body):
        requests.append((method, path))
        assert headers["host"].startswith("127.0.0.1:")
        assert headers["user-agent"].startswith("molecule-uptime-probe/1.0")
        if path == "/redirect":
            return 303, {"Location": "/status"}, b""
        if path == "/loop":
            return 302, {"Location": "/loop"}, b"redirecting"
        if path == "/other-scheme":
            return 302, {"Location": "file:///example.txt"}, b""
        if path == "/huge":
            return 200, {}, b"x" * 1_000_000 + b"healthy"
        if path == "/slow":
            return 200, {"Content-Length": "12"}, b"partial"
        return 200, {"Content-Type": "text/plain", "X-Internal": "fixture"}, b"healthy"

    default, local = (
        FetchUptime(),
        FetchUptime(allow_private_targets=True, ssl_context=loopback_tls[1]),
    )
    bonds = Uptime(BondRegistry())
    assert not bonds.has_provider()
    with pytest.raises(LookupError):
        bonds.get_provider()
    try:
        async with _server(route, tls=loopback_tls[0]) as base:
            bonds.set_provider(default)
            refused = await bonds.probe({"url": base + "/status"})
            assert (
                refused["status"] == "down" and "public address" in refused["message"]
            )
            assert not requests
            bonds.set_provider(local)
            healthy = await bonds.probe(
                {"url": base + "/status", "expectText": "healthy"}
            )
            assert (
                healthy["status"],
                healthy["bodyBytesRead"],
                healthy["expectTextMatched"],
            ) == ("operational", 7, True)
            assert datetime.fromisoformat(healthy["checkedAt"]).tzinfo is not None
            assert healthy["headers"] == {
                "content-type": "text/plain",
                "content-length": "7",
            }
            assert (
                healthy["tls"]["subject"],
                healthy["tls"]["issuer"],
                healthy["tls"]["daysRemaining"],
            ) == ("Loopback Test Service", "Molecule Tests", 0)
            redirect = await bonds.probe({"url": base + "/redirect", "method": "HEAD"})
            assert (
                redirect["method"],
                redirect["redirects"],
                redirect["finalUrl"],
            ) == ("GET", 1, base + "/status")
            assert requests[-2:] == [("HEAD", "/redirect"), ("GET", "/status")]
            head = await bonds.probe({"url": base + "/status", "method": "HEAD"})
            assert (head["status"], head["bodyBytesRead"]) == ("operational", 0)
            limited = await bonds.probe(
                {"url": base + "/huge", "expectText": "healthy"}
            )
            assert (
                limited["status"],
                limited["bodyBytesRead"],
                limited["expectTextMatched"],
            ) == ("down", 1_000_000, False)
            loop = await bonds.probe({"url": base + "/loop"})
            assert (loop["status"], loop["redirects"], loop["httpStatus"]) == (
                "degraded",
                3,
                302,
            )
            invalid = await bonds.probe({"url": base + "/other-scheme"})
            assert invalid["status"] == "down" and "refused" in invalid["message"]
            slow = await bonds.probe({"url": base + "/slow", "timeoutMs": 1000})
            assert (slow["status"], slow["message"]) == (
                "down",
                "Timed out after 1000ms.",
            )
    finally:
        await asyncio.gather(default.close(), local.close())


async def test_hosted_uptime_authenticated_monitor_contract():
    token = uuid4().hex
    url = "https://uptime.example.test"
    received = []
    verdict = {"status": "down", "checkedAt": "2026-08-01T09:00:00.000Z", "url": url}
    monitor = {"id": "first", "alerting": False, "paused": False}
    history = {
        "monitor": monitor,
        "checks": [],
        "summary": {"total": 0, "uptimePercent": None},
    }

    async def route(method, path, headers, body):
        assert method == "POST" and path.startswith("/services/uptime/")
        data = json.loads(body)
        received.append(
            (
                path.rsplit("/", 1)[1],
                headers.get("authorization") == f"bearer {token}",
                data,
            )
        )
        if data.get("url") == url + "/limited":
            return (
                429,
                {"Retry-After": "3"},
                json.dumps(
                    {"errorKey": "broker.error.rateLimited", "error": token}
                ).encode(),
            )
        if data.get("url") == url + "/invalid":
            return 200, {}, b"{}"
        options = {
            "probe": verdict,
            "schedule": {"monitor": monitor},
            "monitors": {"monitors": [monitor]},
            "history": history,
            "remove": {"id": "first", "removed": True},
        }
        return (
            200,
            {"Content-Type": "application/json"},
            json.dumps(options[received[-1][0]]).encode(),
        )

    async with _server(route) as base:
        endpoint = base + "/services"
        uptime = MoleculeUptime(services_url=endpoint, api_key=token)
        assert await uptime.probe({"url": url}) == verdict
        assert (
            await uptime.schedule_monitor(
                {"url": url, "intervalSeconds": 60, "alertPush": None, "paused": False}
            )
            == monitor
        )
        assert await uptime.list_monitors() == [monitor]
        assert await uptime.monitor_history("first", 50) == history
        assert await uptime.remove_monitor("first") == {"id": "first", "removed": True}
        assert received[:5] == [
            (
                "probe",
                True,
                {
                    "url": url,
                    "method": "GET",
                    "timeoutMs": 10_000,
                    "degradedLatencyMs": 2000,
                },
            ),
            (
                "schedule",
                True,
                {
                    "url": url,
                    "method": "GET",
                    "timeoutMs": 10_000,
                    "degradedLatencyMs": 2000,
                    "intervalSeconds": 60,
                    "alertPush": None,
                    "paused": False,
                },
            ),
            ("monitors", True, {}),
            ("history", True, {"limit": 50, "monitorId": "first"}),
            ("remove", True, {"id": "first"}),
        ]
        with pytest.raises(MoleculeServiceError) as limited:
            await uptime.probe({"url": url + "/limited"})
        assert (
            limited.value.status,
            limited.value.error_key,
            limited.value.retry_after_seconds,
        ) == (429, "broker.error.rateLimited", 3)
        assert token not in str(limited.value)
        with pytest.raises(MoleculeServiceError) as invalid:
            await uptime.probe({"url": url + "/invalid"})
        assert invalid.value.status == 502
        with pytest.raises(MoleculeServiceError, match="intervalSeconds"):
            await uptime.schedule_monitor({"url": url, "intervalSeconds": 59})
        with pytest.raises(MoleculeServiceError, match="limit"):
            await uptime.monitor_history("first", 501)
        with pytest.raises(MoleculeServiceError, match="MOLECULE_API_KEY"):
            await MoleculeUptime(services_url=endpoint, api_key="").probe({"url": url})
        assert len(received) == 7
