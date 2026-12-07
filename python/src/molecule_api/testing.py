"""Resource fixtures, async test helpers, and Molecule provider doubles."""

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from random import choices
from string import ascii_letters, digits
from time import monotonic
from typing import TypedDict, Unpack
from uuid import uuid4

from molecule_api.testing_mocks import (
    create_mock_cache,
    create_mock_database,
    create_mock_email,
    create_mock_logger,
    create_mock_queue,
    mock_cache,
    mock_database,
    mock_email,
    mock_logger,
    mock_queue,
)

__all__ = [
    "Deferred",
    "DeviceFixture",
    "DeviceFixtureOverrides",
    "SessionFixture",
    "SessionFixtureOverrides",
    "Spy",
    "SpyCall",
    "UserFixture",
    "UserFixtureOverrides",
    "WaitForOptions",
    "create_deferred",
    "create_device_fixture",
    "create_many",
    "create_mock_cache",
    "create_mock_database",
    "create_mock_email",
    "create_mock_logger",
    "create_mock_queue",
    "create_session_fixture",
    "create_spy",
    "create_user_fixture",
    "expect_throws",
    "mock_cache",
    "mock_database",
    "mock_email",
    "mock_logger",
    "mock_queue",
    "random_email",
    "random_string",
    "random_uuid",
    "wait",
    "wait_for",
]


class UserFixture(TypedDict):
    id: str
    username: str
    email: str | None
    name: str | None
    createdAt: str
    updatedAt: str


class UserFixtureOverrides(TypedDict, total=False):
    id: str
    username: str
    email: str
    name: str
    createdAt: str
    updatedAt: str


class DeviceFixture(TypedDict):
    id: str
    userId: str
    platform: str
    createdAt: str
    updatedAt: str


class DeviceFixtureOverrides(TypedDict, total=False):
    id: str
    userId: str
    platform: str
    createdAt: str
    updatedAt: str


class SessionFixture(TypedDict):
    userId: str
    deviceId: str
    token: str
    expiresAt: str


class SessionFixtureOverrides(TypedDict, total=False):
    userId: str
    deviceId: str
    token: str
    expiresAt: str


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def create_user_fixture(**overrides: Unpack[UserFixtureOverrides]) -> UserFixture:
    now = _iso(datetime.now(UTC))
    return {
        "id": overrides.get("id", random_uuid()),
        "username": overrides.get("username", "user_" + random_string(8).lower()),
        "email": overrides.get("email", random_email().lower()),
        "name": overrides.get("name"),
        "createdAt": overrides.get("createdAt", now),
        "updatedAt": overrides.get("updatedAt", now),
    }


def create_device_fixture(**overrides: Unpack[DeviceFixtureOverrides]) -> DeviceFixture:
    now = _iso(datetime.now(UTC))
    return {
        "id": overrides.get("id", random_uuid()),
        "userId": overrides.get("userId", random_uuid()),
        "platform": overrides.get("platform", "web"),
        "createdAt": overrides.get("createdAt", now),
        "updatedAt": overrides.get("updatedAt", now),
    }


def create_session_fixture(
    **overrides: Unpack[SessionFixtureOverrides],
) -> SessionFixture:
    return {
        "userId": overrides.get("userId", random_uuid()),
        "deviceId": overrides.get("deviceId", random_uuid()),
        "token": overrides.get("token", "test_token_" + random_string(12).lower()),
        "expiresAt": overrides.get(
            "expiresAt", _iso(datetime.now(UTC) + timedelta(days=7))
        ),
    }


def create_many[T](factory: Callable[[int], T], count: int) -> list[T]:
    return [factory(index) for index in range(count)]


async def wait(milliseconds: float) -> None:
    await asyncio.sleep(milliseconds / 1000)


class WaitForOptions(TypedDict, total=False):
    timeout: float
    interval: float


async def wait_for(
    condition: Callable[[], bool | Awaitable[bool]],
    options: WaitForOptions | None = None,
) -> None:
    settings = options or {}
    timeout, interval = settings.get("timeout", 5000), settings.get("interval", 100)
    deadline = monotonic() + timeout / 1000
    while True:
        ready = condition()
        matched = await ready if inspect.isawaitable(ready) else ready
        if matched:
            return
        if monotonic() >= deadline:
            raise TimeoutError(f"wait_for timed out after {timeout}ms")
        await wait(interval)


@dataclass(frozen=True)
class Deferred[T]:
    promise: asyncio.Future[T]

    def resolve(self, value: T) -> None:
        if not self.promise.done():
            self.promise.set_result(value)

    def reject(self, error: Exception) -> None:
        if not self.promise.done():
            self.promise.set_exception(error)


def create_deferred[T]() -> Deferred[T]:
    return Deferred(asyncio.get_running_loop().create_future())


async def expect_throws(
    function: Callable[[], object], error_type: type[Exception] | None = None
) -> Exception:
    try:
        result = function()
        if inspect.isawaitable(result):
            await result
    except Exception as error:
        if error_type is not None and not isinstance(error, error_type):
            raise AssertionError(
                f"Expected {error_type.__name__}, got {type(error).__name__}."
            ) from error
        return error
    raise AssertionError("Expected function to throw")


@dataclass
class SpyCall[T]:
    args: tuple[object, ...]
    kwargs: dict[str, object]
    result: T | None = None


class Spy[**P, R]:
    def __init__(self, implementation: Callable[P, R] | None = None) -> None:
        self.implementation = implementation
        self.calls: list[SpyCall[R]] = []

    @property
    def call_count(self) -> int:
        return len(self.calls)

    def __call__(self, *args: P.args, **kwargs: P.kwargs) -> R | None:
        call: SpyCall[R] = SpyCall(args, dict(kwargs))
        self.calls.append(call)
        if self.implementation is not None:
            call.result = self.implementation(*args, **kwargs)
        return call.result

    def reset(self) -> None:
        self.calls.clear()


def create_spy[**P, R](implementation: Callable[P, R] | None = None) -> Spy[P, R]:
    return Spy(implementation)


def random_string(length: int = 10) -> str:
    return "".join(choices(ascii_letters + digits, k=length))


def random_email() -> str:
    return f"{random_string(8)}@test.molecule.dev"


def random_uuid() -> str:
    return str(uuid4())
