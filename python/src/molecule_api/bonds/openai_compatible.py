"""Shared authenticated HTTP transport for chat providers."""

import asyncio
import json
from collections.abc import AsyncIterator, Iterator, Mapping
from contextlib import suppress
from math import isfinite
from typing import Protocol
from uuid import uuid4

import httpx

from molecule_api.ai import (
    AiRateLimitCallback,
    AiRateLimitEvent,
    ChatEvent,
    ChatParams,
    ProviderResponseMeta,
)
from molecule_api.bonds.chat_completions import (
    ChatStream,
    chat_body,
    nonstream_chat,
    object_fields,
    sse_payloads,
)
from molecule_api.bonds.json_http import _retry_after
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.openai_responses import (
    ResponsesStream,
    nonstream_responses,
    responses_body,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload


def _notify(callback: AiRateLimitCallback | None, result: AiRateLimitEvent) -> None:
    if callback is not None:
        with suppress(Exception):
            callback(result.copy())


async def _bounded_body(response: httpx.Response, maximum: int) -> bytes:
    body = bytearray()
    async for chunk in response.aiter_bytes():
        if len(body) + len(chunk) > maximum:
            raise ValueError(
                "The model response exceeded the configured response limit."
            )
        body.extend(chunk)
    return bytes(body)


class StreamState(Protocol):
    complete: bool

    def events(self, packet: Mapping[str, object]) -> Iterator[ChatEvent]: ...
    def finish(self) -> Iterator[ChatEvent]: ...


class ChatHttp:
    name: str
    _key_header = "Authorization"
    _key_prefix = "Bearer "
    _retry_statuses = frozenset({429, 503})

    def __init__(
        self,
        *,
        api_key: str,
        endpoint: str,
        default_model: str,
        max_tokens: int = 4096,
        timeout_ms: float = 300_000,
        on_rate_limit: AiRateLimitCallback | None = None,
        official: bool = False,
        required_key: str | None = None,
        use_responses: bool = False,
        check_openai_quota: bool = False,
    ) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0 or max_tokens <= 0:
            raise ValueError("The model timeout and token limit must be positive.")
        try:
            target = httpx.URL(validate_services_url(endpoint))
            if target.userinfo or target.query or target.fragment:
                raise ValueError(
                    "Model endpoints may not include credentials, a query, or a fragment."
                )
        except (httpx.InvalidURL, ValueError):
            raise ValueError(
                "The model endpoint requires HTTPS or a private HTTP address."
            ) from None
        self._endpoint = str(target)
        self._metadata_endpoint = self._endpoint
        self._key = api_key
        self._model = default_model
        self._max_tokens = max_tokens
        self._on_limit = on_rate_limit
        self._official = official
        self._required_key = required_key
        self._use_responses = use_responses
        self._explicit_terminal = use_responses
        self._check_openai_quota = check_openai_quota
        self._http = PrivateEndpoint(timeout_ms / 1000)

    async def close(self) -> None:
        await self._http.close()

    def _request_endpoint(self, model: str, stream: bool) -> str:
        return self._endpoint

    def _headers(
        self, params: ChatParams, request_id: str, stream: bool
    ) -> dict[str, str]:
        headers = {
            "Accept": "text/event-stream" if stream else "application/json",
            "Content-Type": "application/json",
            "X-Mol-Request-Id": request_id,
        }
        if self._key:
            headers[self._key_header] = self._key_prefix + self._key
        return headers

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        if self._use_responses:
            return responses_body(
                params, model, params.get("maxTokens", self._max_tokens), stream=stream
            )
        return chat_body(
            params,
            model,
            params.get("maxTokens", self._max_tokens),
            stream=stream,
            official=self._official,
        )

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        if self._use_responses:
            return nonstream_responses(packet, metadata, model)
        return nonstream_chat(packet, metadata)

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> StreamState:
        return (
            ResponsesStream(metadata, model)
            if self._use_responses
            else ChatStream(metadata)
        )

    async def _receive(
        self,
        response: httpx.Response,
        params: ChatParams,
        metadata: ProviderResponseMeta,
        *,
        model: str,
        stream: bool,
    ) -> AsyncIterator[ChatEvent]:
        if (
            not stream
            or "text/event-stream"
            not in response.headers.get("content-type", "").lower()
        ):
            packet = object_fields(json.loads(await _bounded_body(response, 8_388_608)))
            for event in self._nonstream(packet, metadata, model):
                yield event
            return
        state = self._stream_state(metadata, model)
        signal = params.get("signal")
        async for payload in sse_payloads(response):
            if signal is not None and signal.is_set():
                yield {"type": "error", "message": "The model request was cancelled."}
                return
            if payload == "[DONE]":
                if not self._explicit_terminal:
                    state.complete = True
                break
            if payload is None:
                yield {"type": "keep_alive"}
                continue
            try:
                packet = object_fields(json.loads(payload))
            except (ValueError, RecursionError):
                yield {"type": "keep_alive"}
                continue
            if packet.get("error"):
                yield {
                    "type": "error",
                    "message": "The model reported an error during streaming.",
                }
                return
            packet_events = list(state.events(packet))
            if not packet_events:
                packet_events.append({"type": "keep_alive"})
            for event in packet_events:
                yield event
                if event["type"] == "error":
                    return
        if state.complete:
            for event in state.finish():
                yield event
        else:
            yield {
                "type": "error",
                "message": "The model stream ended before completion.",
            }

    async def chat(self, params: ChatParams) -> AsyncIterator[ChatEvent]:
        signal = params.get("signal")
        if signal is not None and signal.is_set():
            yield {"type": "error", "message": "The model request was cancelled."}
            return
        if self._required_key and not self._key:
            yield {
                "type": "error",
                "message": f"Set {self._required_key} to use the {self.name} endpoint.",
            }
            return
        model, stream = params.get("model", self._model), params.get("stream", True)
        request_id = params.get("requestId") or uuid4().hex
        metadata: ProviderResponseMeta = {
            "requestId": request_id,
            "endpoint": self._metadata_endpoint,
        }
        headers = self._headers(params, request_id, stream)
        try:
            body = encode_payload(self._body(params, model, stream))
            endpoint = self._request_endpoint(model, stream)
            for attempt in range(1, 5):
                async with self._http.stream(
                    "POST", endpoint, body, headers
                ) as response:
                    if response.is_success:
                        trace = response.headers.get(
                            "x-request-id"
                        ) or response.headers.get("request-id")
                        if trace:
                            metadata["traceId"] = trace
                        async for event in self._receive(
                            response, params, metadata, model=model, stream=stream
                        ):
                            yield event
                        return
                    status = response.status_code
                    delay = await self._retry(response, params, model, attempt)
                if delay is None:
                    callback = params.get("onProviderHttpError")
                    if callback is not None:
                        with suppress(Exception):
                            callback(status, f"HTTP {status}")
                    yield {
                        "type": "error",
                        "message": f"The model endpoint returned HTTP {status}.",
                    }
                    return
                if signal is None:
                    await asyncio.sleep(delay)
                else:
                    try:
                        await asyncio.wait_for(signal.wait(), delay)
                    except TimeoutError:
                        pass
                    if signal.is_set():
                        yield {
                            "type": "error",
                            "message": "The model request was cancelled.",
                        }
                        return
        except (
            httpx.HTTPError,
            TimeoutError,
            TypeError,
            ValueError,
            RecursionError,
            OSError,
        ) as error:
            yield {
                "type": "error",
                "message": f"The model request could not complete ({type(error).__name__}).",
            }

    async def _retry(
        self, response: httpx.Response, params: ChatParams, model: str, attempt: int
    ) -> float | None:
        status = response.status_code
        if status not in self._retry_statuses:
            return None
        delay = _retry_after(response.headers.get("retry-after"))
        wait = min(delay, 60) if delay is not None else min(2 ** (attempt - 1), 30)
        exhausted = False
        if status == 429 and self._check_openai_quota:
            try:
                error = object_fields(
                    object_fields(
                        json.loads(await _bounded_body(response, 65_536))
                    ).get("error")
                )
                exhausted = (
                    error.get("code")
                    in ("insufficient_quota", "billing_hard_limit_reached")
                    or error.get("type") == "insufficient_quota"
                )
            except (ValueError, httpx.HTTPError, RecursionError):
                pass
        will_retry = attempt < 4 and not exhausted
        details: AiRateLimitEvent = {
            "provider": self.name,
            "model": model,
            "status": status,
            "attempt": attempt,
            "willRetry": will_retry,
            "retryInMs": wait * 1000 if will_retry else 0,
        }
        if delay is not None:
            details["retryAfterSeconds"] = delay
        _notify(self._on_limit, details)
        if will_retry:
            _notify(params.get("onProviderWait"), details)
        return wait if will_retry else None


OpenAICompatible = ChatHttp
