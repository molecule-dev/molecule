"""Raw WebSocket transport for the Molecule realtime protocol on ASGI."""

import asyncio
import json
import os

from fastapi import FastAPI, WebSocket
from fastapi.encoders import jsonable_encoder
from starlette.websockets import WebSocketDisconnect, WebSocketState

from molecule_api.bonds.realtime_hub import ConnectedClient, RealtimeHub

_MAX_FRAME = 1_048_576


class WebSocketRealtime(RealtimeHub):
    def __init__(self, path: str = "/") -> None:
        super().__init__()
        if not path.startswith("/") or "{" in path or "}" in path:
            raise ValueError("WebSocket path must be a literal app path")
        self.path = path

    @classmethod
    def from_environment(cls) -> "WebSocketRealtime":
        return cls(os.getenv("WS_PATH", "/"))

    def mount(self, app: FastAPI) -> None:
        app.add_api_websocket_route(self.path, self._listen)

    async def _listen(self, websocket: WebSocket) -> None:
        await websocket.accept()
        lock = asyncio.Lock()

        async def send(event: str, data: object) -> None:
            async with lock:
                if websocket.application_state is WebSocketState.CONNECTED:
                    await websocket.send_json(
                        jsonable_encoder({"event": event, "data": data})
                    )

        async def close() -> None:
            async with lock:
                if websocket.application_state is WebSocketState.CONNECTED:
                    await websocket.close(1001)

        try:
            client_id = await self.connect(
                ConnectedClient(
                    send, close, dict(websocket.query_params), dict(websocket.headers)
                ),
                address=websocket.client.host if websocket.client else None,
            )
        except RuntimeError:
            await close()
            return
        reason = "close:1000"
        try:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    reason = f"close:{message.get('code', 1000)}"
                    break
                raw = message.get("text") or message.get("bytes")
                if not raw:
                    continue
                wire_length = len(raw.encode("utf-8")) if isinstance(raw, str) else len(raw)
                if wire_length > _MAX_FRAME:
                    reason = "close:1009"
                    async with lock:
                        await websocket.close(1009)
                    break
                try:
                    packet = json.loads(raw)
                except (ValueError, UnicodeError, RecursionError):
                    continue
                if isinstance(packet, dict):
                    await self.receive(client_id, packet)
        except WebSocketDisconnect as exc:
            reason = f"close:{exc.code}"
        finally:
            await self.disconnect(client_id, reason)
