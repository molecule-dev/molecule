"""Reusable proxy transports for SDKs that need an explicit HTTP agent."""

import os
import re
from collections.abc import Mapping
from ssl import SSLContext
from threading import Lock
from typing import NotRequired, TypedDict
from urllib.parse import urlsplit

from httpx import AsyncHTTPTransport, HTTPTransport, Limits

_PORTS = {"ftp": 21, "gopher": 70, "http": 80, "https": 443, "ws": 80, "wss": 443}
_PROXY_HOST = re.compile(r"(.+):([0-9]+)")


class ProxyAgentOptions(TypedDict):
    keep_alive: NotRequired[bool]


class ProxyAgentPair(TypedDict):
    httpAgent: NotRequired[HTTPTransport]
    httpsAgent: NotRequired[HTTPTransport]


def _env(environment: Mapping[str, str], key: str) -> str:
    return environment.get(key) or environment.get(key.upper()) or ""


def _bypasses(host: str, port: int, rules: str) -> bool:
    for rule in re.split(r"[,\s]", rules.lower()):
        if not rule:
            continue
        if match := _PROXY_HOST.fullmatch(rule):
            rule = match[1]
            expected_port = int(match[2])
            if expected_port and expected_port != port:
                continue
        if rule.startswith((".", "*")):
            if host.endswith(rule.removeprefix("*")):
                return True
        elif host == rule:
            return True
    return False


def get_proxy_url(
    target_url: str, *, environment: Mapping[str, str] | None = None
) -> str | None:
    """Resolve the proxy for an absolute URL using standard environment variables."""
    environment = os.environ if environment is None else environment
    try:
        target = urlsplit(target_url)
        if not target.hostname or not target.scheme:
            return None
        host = target.hostname
        host = f"[{host}]" if ":" in host else host.encode("idna").decode("ascii")
        port = target.port or _PORTS.get(target.scheme, 0)
    except (ValueError, UnicodeError):
        return None
    if _bypasses(host, port, _env(environment, "no_proxy")):
        return None
    proxy = _env(environment, f"{target.scheme}_proxy") or _env(
        environment, "all_proxy"
    )
    if not proxy:
        return None
    return proxy if "://" in proxy else f"{target.scheme}://{proxy}"


def should_proxy(target_url: str) -> bool:
    return get_proxy_url(target_url) is not None


class ProxyAgents:
    """Cache one connection pool per proxy, protocol, and keep-alive option."""

    def __init__(self, *, tls: SSLContext | None = None) -> None:
        self._verify = tls if tls is not None else True
        self._lock = Lock()
        self._sync: dict[tuple[str, bool, bool], HTTPTransport] = {}
        self._async: dict[tuple[str, bool, bool], AsyncHTTPTransport] = {}

    def get_proxy_agent(
        self, target_url: str, *, keep_alive: bool = True
    ) -> HTTPTransport | None:
        proxy = get_proxy_url(target_url)
        if proxy is None:
            return None
        key = (proxy, target_url.startswith("https:"), keep_alive)
        with self._lock:
            if key not in self._sync:
                limits = Limits(max_keepalive_connections=20 if keep_alive else 0)
                self._sync[key] = HTTPTransport(
                    proxy=proxy, limits=limits, trust_env=False, verify=self._verify
                )
            return self._sync[key]

    def get_async_proxy_agent(
        self, target_url: str, *, keep_alive: bool = True
    ) -> AsyncHTTPTransport | None:
        proxy = get_proxy_url(target_url)
        if proxy is None:
            return None
        key = (proxy, target_url.startswith("https:"), keep_alive)
        with self._lock:
            if key not in self._async:
                limits = Limits(max_keepalive_connections=20 if keep_alive else 0)
                self._async[key] = AsyncHTTPTransport(
                    proxy=proxy, limits=limits, trust_env=False, verify=self._verify
                )
            return self._async[key]

    def get_proxy_agents(
        self, target_url: str, *, keep_alive: bool = True
    ) -> ProxyAgentPair | None:
        agent = self.get_proxy_agent(target_url, keep_alive=keep_alive)
        if agent is None:
            return None
        return (
            {"httpsAgent": agent}
            if target_url.startswith("https:")
            else {"httpAgent": agent}
        )

    def reset_proxy_agents(self) -> None:
        with self._lock:
            agents = list(self._sync.values())
            self._sync.clear()
        for agent in agents:
            agent.close()

    async def reset_async_proxy_agents(self) -> None:
        with self._lock:
            agents = list(self._async.values())
            self._async.clear()
        for agent in agents:
            await agent.aclose()


_agents = ProxyAgents()
get_proxy_agent = _agents.get_proxy_agent
get_async_proxy_agent = _agents.get_async_proxy_agent
get_proxy_agents = _agents.get_proxy_agents
reset_proxy_agents = _agents.reset_proxy_agents
reset_async_proxy_agents = _agents.reset_async_proxy_agents
