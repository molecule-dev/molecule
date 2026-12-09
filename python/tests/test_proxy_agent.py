"""Proxy environment and live loopback forwarding for explicit SDK transports."""

import asyncio
from contextlib import suppress

import httpx
import pytest

from molecule_api.proxy_agent import ProxyAgents, get_proxy_url


@pytest.mark.parametrize(
    ("target", "environment", "expected"),
    [
        ("stripe.test", {"HTTPS_PROXY": "http://proxy.test:3128"}, None),
        ("https://stripe.test", {"HTTP_PROXY": "http://proxy.test:3128"}, None),
        (
            "https://stripe.test",
            {"https_proxy": "http://lower.test", "HTTPS_PROXY": "http://upper.test"},
            "http://lower.test",
        ),
        ("http://s3.test", {"ALL_PROXY": "proxy.test:3128"}, "http://proxy.test:3128"),
        (
            "https://api.example.test",
            {"ALL_PROXY": "http://proxy.test", "NO_PROXY": ".example.test"},
            None,
        ),
        (
            "https://example.test",
            {"ALL_PROXY": "http://proxy.test", "NO_PROXY": ".example.test"},
            "http://proxy.test",
        ),
        (
            "https://api.example.test",
            {"ALL_PROXY": "http://proxy.test", "NO_PROXY": "api.example.test:443"},
            None,
        ),
        (
            "https://api.example.test:8443",
            {"ALL_PROXY": "http://proxy.test", "NO_PROXY": "api.example.test:443"},
            "http://proxy.test",
        ),
        (
            "http://[::1]:8080",
            {"ALL_PROXY": "http://proxy.test", "no_proxy": "[::1]:8080"},
            None,
        ),
        (
            "http://example.test",
            {"ALL_PROXY": "http://proxy.test", "NO_PROXY": "*,other.test"},
            None,
        ),
    ],
)
def test_proxy_url_accepts_standard_environment(target, environment, expected):
    assert get_proxy_url(target, environment=environment) == expected


async def test_proxy_agents_forward_http_and_attempt_https_connect(monkeypatch):
    requests = []

    async def proxy(reader, writer):
        try:
            headers = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5)
            line = headers.split(b"\r\n", 1)[0]
            requests.append(line)
            if line.startswith(b"CONNECT "):
                writer.write(
                    b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
            else:
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nlive"
                )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    agents = ProxyAgents()
    server = await asyncio.start_server(proxy, "127.0.0.1", 0)
    async with server:
        port = server.sockets[0].getsockname()[1]
        for key in (
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
        ):
            monkeypatch.delenv(key, raising=False)
        assert agents.get_proxy_agent("http://upstream.invalid") is None
        monkeypatch.setenv("ALL_PROXY", f"http://127.0.0.1:{port}")
        sync = agents.get_proxy_agent("http://upstream.invalid")
        assert agents.get_proxy_agent("http://another.invalid") is sync
        assert agents.get_proxy_agents("http://upstream.invalid") == {"httpAgent": sync}
        assert (
            agents.get_proxy_agent("http://upstream.invalid", keep_alive=False)
            is not sync
        )
        assert list(agents.get_proxy_agents("https://upstream.invalid")) == [
            "httpsAgent"
        ]
        agents.reset_proxy_agents()
        assert agents.get_proxy_agent("http://upstream.invalid") is not sync
        agent = agents.get_async_proxy_agent("http://upstream.invalid")
        assert agents.get_async_proxy_agent("http://another.invalid") is agent
        try:
            async with httpx.AsyncClient(transport=agent, trust_env=False) as client:
                response = await client.get("http://upstream.invalid/health")
                assert response.status_code == 200 and response.text == "live"
            async with httpx.AsyncClient(
                transport=agents.get_async_proxy_agent("https://upstream.invalid"),
                trust_env=False,
            ) as client:
                with pytest.raises(httpx.ProxyError, match="407"):
                    await client.get("https://upstream.invalid/health")
            assert requests == [
                b"GET http://upstream.invalid/health HTTP/1.1",
                b"CONNECT upstream.invalid:443 HTTP/1.1",
            ]
        finally:
            agents.reset_proxy_agents()
            await agents.reset_async_proxy_agents()


async def test_https_proxy_tunnels_to_a_verified_tls_service(monkeypatch, loopback_tls):
    server_context, client_context = loopback_tls

    async def service(reader, writer):
        try:
            assert (await reader.readuntil(b"\r\n\r\n")).startswith(
                b"GET /health HTTP/1.1\r\n"
            )
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
            )
            await writer.drain()
        finally:
            writer.close()
            with suppress(ConnectionError):
                await writer.wait_closed()

    async def copy(source, destination):
        while data := await source.read(65_536):
            destination.write(data)
            await destination.drain()

    async with await asyncio.start_server(
        service, "127.0.0.1", 0, ssl=server_context
    ) as upstream:
        upstream_port = upstream.sockets[0].getsockname()[1]
        tunnel_requests = []

        async def tunnel(reader, writer):
            service_writer = None
            try:
                headers = await reader.readuntil(b"\r\n\r\n")
                expected = f"CONNECT 127.0.0.1:{upstream_port} HTTP/1.1".encode()
                if not headers.startswith(expected + b"\r\n"):
                    writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
                    return
                tunnel_requests.append(expected)
                service_reader, service_writer = await asyncio.open_connection(
                    "127.0.0.1", upstream_port
                )
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                tasks = [
                    asyncio.create_task(copy(reader, service_writer)),
                    asyncio.create_task(copy(service_reader, writer)),
                ]
                _, pending = await asyncio.wait(
                    tasks, return_when=asyncio.FIRST_COMPLETED
                )
                for task in pending:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            finally:
                for connection in (writer, service_writer):
                    if connection is not None:
                        connection.close()
                        with suppress(ConnectionError):
                            await connection.wait_closed()

        agents = ProxyAgents(tls=client_context)
        async with await asyncio.start_server(tunnel, "127.0.0.1", 0) as proxy:
            proxy_port = proxy.sockets[0].getsockname()[1]
            monkeypatch.setenv("https_proxy", f"http://127.0.0.1:{proxy_port}")
            monkeypatch.setenv("no_proxy", "unmatched.invalid")
            target = f"https://127.0.0.1:{upstream_port}/health"
            try:
                async with httpx.AsyncClient(
                    transport=agents.get_async_proxy_agent(target), trust_env=False
                ) as client:
                    response = await client.get(target)
                    assert response.status_code == 200 and response.text == "ok"
                assert len(tunnel_requests) == 1
            finally:
                await agents.reset_async_proxy_agents()
