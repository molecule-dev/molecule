"""Server-sent events and scoped client messages on a shared ASGI route."""

import asyncio
import hmac
import json
import os
from collections.abc import AsyncIterator, Mapping

from fastapi import FastAPI, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, StreamingResponse

from molecule_api.bonds.realtime_hub import ConnectedClient, RealtimeHub

_MAX_BODY = 1_048_576
_MAX_STREAM_BUFFER = 1_048_576


class SSERealtime(RealtimeHub):
    def __init__(
        self,
        path: str = "/sse",
        *,
        keep_alive_seconds: float = 30,
        headers: Mapping[str, str] | None = None,
        cors_origin: str = "*",
    ) -> None:
        super().__init__()
        if not path.startswith("/") or "{" in path or "}" in path:
            raise ValueError("SSE path must be a literal app path")
        if keep_alive_seconds <= 0:
            raise ValueError("SSE keepalive must be positive")
        self.path, self.keep_alive_seconds = path, keep_alive_seconds
        self.headers = dict(headers or {})
        self.cors_origin = cors_origin

    @classmethod
    def from_environment(cls) -> "SSERealtime":
        deployment = os.getenv("NODE_ENV") or os.getenv("ENVIRONMENT")
        default_origin = (
            os.getenv("APP_ORIGIN") or os.getenv("SITE_ORIGIN")
            if deployment == "production"
            else None
        )
        return cls(
            os.getenv("SSE_PATH", "/sse"),
            cors_origin=os.getenv("SSE_CORS_ORIGIN") or default_origin or "*",
        )

    def mount(self, app: FastAPI) -> None:
        app.add_api_route(self.path, self.subscribe, methods=["GET"])
        app.add_api_route(self.path, self.post, methods=["POST"])
        app.add_api_route(self.path, self.options, methods=["OPTIONS"], status_code=204)

    def _cors_headers(self) -> dict[str, str]:
        headers = {"Access-Control-Allow-Origin": self.cors_origin}
        if self.cors_origin != "*":
            headers["Access-Control-Allow-Credentials"] = "true"
        return headers

    async def options(self) -> Response:
        return Response(
            status_code=204,
            headers={
                **self._cors_headers(),
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Authorization",
            },
        )

    def _frame(self, event: str, data: object) -> bytes:
        if not event or any(char in event for char in "\r\n"):
            raise ValueError("Invalid SSE event name")
        payload = json.dumps(
            jsonable_encoder(data),
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        return f"event: {event}\ndata: {payload}\n\n".encode()

    async def _stream(self, request: Request) -> AsyncIterator[bytes]:
        queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)
        queued_bytes = 0
        closed = False

        async def close() -> None:
            nonlocal closed, queued_bytes
            if closed:
                return
            closed = True
            while not queue.empty():
                queue.get_nowait()
            queued_bytes = 0
            queue.put_nowait(None)

        async def send(event: str, data: object) -> None:
            nonlocal queued_bytes
            if closed:
                raise ConnectionError("SSE client is closed")
            frame = self._frame(event, data)
            if queue.full() or queued_bytes + len(frame) > _MAX_STREAM_BUFFER:
                await close()
                raise ConnectionError("SSE client did not read available events")
            queued_bytes += len(frame)
            queue.put_nowait(frame)

        params = request.query_params.multi_items()
        auth = {key: value for key, value in params if key not in {"room", "rooms"}}
        if authorization := request.headers.get("authorization"):
            auth["authorization"] = authorization
        remote = request.client.host if request.client else None
        identifier = await self.connect(
            ConnectedClient(send, close, auth, dict(request.headers)),
            before_handlers=True,
        )
        try:
            yield self._frame("connected", {"clientId": identifier})
            await self.connected(identifier, remote)
            rooms = {
                room.strip(): None
                for key, value in params
                if key in {"room", "rooms"}
                for room in value.split(",")
                if room.strip()
            }
            for room in rooms:
                await self.join_by_name(identifier, room)
            while True:
                try:
                    frame = await asyncio.wait_for(queue.get(), self.keep_alive_seconds)
                except TimeoutError:
                    yield b": keepalive\n\n"
                    continue
                if frame is None:
                    break
                queued_bytes -= len(frame)
                yield frame
        finally:
            await self.disconnect(identifier, "connection closed")

    async def subscribe(self, request: Request) -> Response:
        return StreamingResponse(
            self._stream(request),
            media_type="text/event-stream",
            headers={
                **self._cors_headers(),
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
                **self.headers,
            },
        )

    @staticmethod
    def _same_handshake(client: ConnectedClient, request: Request) -> bool:
        for key in ("authorization", "cookie"):
            expected = client.headers.get(key)
            if isinstance(expected, str) and not hmac.compare_digest(
                expected.encode(), request.headers.get(key, "").encode()
            ):
                return False
        token = client.auth.get("token")
        if isinstance(token, str):
            posted = request.query_params.get("token") or request.headers.get(
                "authorization", ""
            ).removeprefix("Bearer ")
            if not hmac.compare_digest(posted.encode(), token.encode()):
                return False
        return True

    def _reply(self, data: Mapping[str, object], status: int) -> JSONResponse:
        return JSONResponse(
            dict(data), status_code=status, headers=self._cors_headers()
        )

    async def post(self, request: Request) -> Response:
        body = bytearray()
        async for part in request.stream():
            if len(body) + len(part) > _MAX_BODY:
                return self._reply({"error": "Message is too large"}, 413)
            body.extend(part)
        try:
            packet = json.loads(body)
        except (ValueError, UnicodeError, RecursionError):
            return self._reply({"error": "Invalid JSON"}, 400)
        identifier = packet.get("clientId") if isinstance(packet, dict) else None
        if not isinstance(identifier, str) or not identifier:
            return self._reply({"error": "Missing clientId"}, 400)
        client = self.get_client(identifier)
        if client is None or not self._same_handshake(client, request):
            return self._reply({"error": "Unknown clientId"}, 404)
        error = await self.receive(identifier, packet, http=True)
        if error:
            return self._reply({"error": error[1]}, error[0])
        event = packet.get("event", "message")
        status = 202 if event in ("molecule:join", "molecule:leave") else 200
        return self._reply({"ok": True}, status)
