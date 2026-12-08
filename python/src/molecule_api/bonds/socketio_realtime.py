"""Socket.IO transport for the Molecule room, presence, and application events."""

import os
from collections.abc import Mapping, Sequence
from typing import Any, Literal

from fastapi import FastAPI
from starlette.datastructures import Headers

from molecule_api.bonds.realtime_hub import ConnectedClient, RealtimeHub


class SocketIORealtime(RealtimeHub):
    _retain_managed_rooms_on_disconnect = True

    def __init__(
        self,
        path: str = "/socket.io",
        *,
        namespace: str = "/",
        origins: str | Sequence[str] | None = None,
        ping_interval: float = 25,
        ping_timeout: float = 20,
        max_http_buffer_size: int = 1_000_000,
        transports: Sequence[Literal["polling", "websocket"]] | None = None,
        allow_upgrades: bool = True,
        cors_credentials: bool = True,
    ) -> None:
        super().__init__()
        path = path.rstrip("/")
        if not path.startswith("/") or "{" in path or "}" in path:
            raise ValueError("Socket.IO must use a literal non-root app path")
        if not namespace.startswith("/"):
            raise ValueError("Socket.IO namespace must start with a slash")
        import socketio

        self.path = path
        self.namespace = namespace
        self._mounted = False
        candidates = (
            list(origins)
            if origins is not None and not isinstance(origins, str)
            else origins
        )
        self._server = socketio.AsyncServer(
            async_mode="asgi",
            cors_allowed_origins=candidates,
            cors_credentials=cors_credentials,
            ping_interval=ping_interval,
            ping_timeout=ping_timeout,
            max_http_buffer_size=max_http_buffer_size,
            transports=list(transports) if transports is not None else None,
            allow_upgrades=allow_upgrades,
            logger=False,
            engineio_logger=False,
        )
        self._transport = socketio.ASGIApp(self._server, socketio_path=self.path)
        self._server.on("connect", handler=self._connect, namespace=namespace)
        self._server.on("disconnect", handler=self._disconnect, namespace=namespace)
        self._server.on("*", handler=self._dispatch, namespace=namespace)

    @classmethod
    def from_environment(cls) -> "SocketIORealtime":
        configured = (
            os.getenv("SOCKETIO_CORS_ORIGINS") or os.getenv("APP_ORIGIN") or None
        )
        origins = (
            [origin.strip() for origin in configured.split(",") if origin.strip()]
            if configured and "," in configured
            else configured
        )
        return cls(
            os.getenv("SOCKETIO_PATH", "/socket.io"),
            namespace=os.getenv("SOCKETIO_NAMESPACE", "/"),
            origins=origins,
        )

    def mount(self, app: FastAPI) -> None:
        if not self._mounted:
            app.mount(self.path, self._transport)
            self._mounted = True

    async def broadcast(self, room_id: str, event: str, data: object) -> None:
        # Socket.IO emits safely even when there are no subscribers.
        if room_id in self._rooms or room_id in self._protocol_rooms:
            await super().broadcast(room_id, event, data)

    async def _connect(
        self, sid: str, environ: Mapping[str, Any], auth: object = None
    ) -> bool:
        async def send(event: str, data: object) -> None:
            await self._server.emit(event, data, to=sid, namespace=self.namespace)

        async def close() -> None:
            await self._server.disconnect(sid, namespace=self.namespace)

        scope = environ.get("asgi.scope")
        headers = dict(Headers(scope=scope)) if scope else {}
        remote = scope.get("client") if scope else None
        client = ConnectedClient(
            send, close, dict(auth) if isinstance(auth, Mapping) else {}, headers
        )
        try:
            await self.connect(
                client, address=remote[0] if remote else None, identifier=sid
            )
        except RuntimeError:
            return False
        return True

    async def _disconnect(self, sid: str, reason: str = "connection closed") -> None:
        await self.disconnect(sid, reason)

    async def _dispatch(self, event: str, sid: str, *args: object) -> None:
        await self.receive(sid, {"event": event, "data": args[0] if args else None})

    async def close(self) -> None:
        if self._closed:
            return
        self._disconnection.clear()
        await super().close()
        await self._server.shutdown()
