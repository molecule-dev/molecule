"""Fly Machines rollout adapters with explicit app ownership and readiness callbacks."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from time import monotonic
from typing import Any, TypedDict

from molecule_api.command_process import run_command
from molecule_api.deploy_rollout import RolloutInstance

_APP_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
_MACHINE_ID = re.compile(r"[0-9a-f]{14}")
_DURATION_PART = re.compile(r"([0-9]+)(ms|s|m|h)")
_DURATION_UNITS = {"ms": 1, "s": 1_000, "m": 60_000, "h": 3_600_000}


class FlyMachine(RolloutInstance):
    state: str
    imageRef: str | None
    version: str | None
    gracePeriodMs: int


class FlyTargetSet(TypedDict):
    ids: list[str]
    imageRef: str
    machineVersions: dict[str, str]


@dataclass(frozen=True)
class FlyCommandResult:
    status: int | None
    stdout: str = ""
    stderr: str = ""


type FlyCommandRunner = Callable[[Sequence[str]], Awaitable[FlyCommandResult]]


def flyctl_runner(
    *, cwd: Path | None = None, executable: str = "flyctl"
) -> FlyCommandRunner:
    async def invoke(args: Sequence[str]) -> FlyCommandResult:
        try:
            result = await run_command((executable, *args), cwd=cwd, timeout=300)
        except (OSError, TimeoutError):
            return FlyCommandResult(None)
        return FlyCommandResult(result.code, result.stdout, result.stderr)

    return invoke


def parse_fly_duration_ms(value: object) -> int:
    if not isinstance(value, str) or not re.fullmatch(
        r"(?:[0-9]+(?:ms|s|m|h))+", value
    ):
        return 0
    return sum(
        int(amount) * _DURATION_UNITS[unit]
        for amount, unit in _DURATION_PART.findall(value)
    )


def _object(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _items(value: object) -> list[Any]:
    return value if isinstance(value, list) else []


def service_check_grace_ms(machine: object) -> int:
    config = _object(_object(machine).get("config"))
    return max(
        (
            parse_fly_duration_ms(_object(check).get("grace_period"))
            for service in _items(config.get("services"))
            for check in _items(_object(service).get("checks"))
        ),
        default=0,
    )


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _image_ref(image: object) -> str | None:
    if isinstance(image, str):
        return image or None
    data = _object(image)
    if not (registry := _text(data.get("registry"))) or not (
        repository := _text(data.get("repository"))
    ):
        return None
    if digest := _text(data.get("digest")):
        return f"{registry}/{repository}@{digest}"
    if tag := _text(data.get("tag")):
        return f"{registry}/{repository}:{tag}"
    return None


def parse_fly_machine_list(raw: str) -> list[FlyMachine]:
    try:
        machines = json.loads(raw)
    except ValueError:
        raise ValueError("could not parse the flyctl Machine list") from None
    if not isinstance(machines, list):
        raise TypeError("flyctl Machine list did not return an array")
    result: list[FlyMachine] = []
    for item in machines:
        machine = _object(item)
        config = _object(machine.get("config"))
        result.append(
            {
                "id": _text(machine.get("id")) or "",
                "state": _text(machine.get("state")) or "",
                "imageRef": _image_ref(config.get("image"))
                or _image_ref(machine.get("image_ref")),
                "version": _text(machine.get("instance_id"))
                or _text(machine.get("version")),
                "gracePeriodMs": service_check_grace_ms(machine),
            }
        )
    return result


def _require_machine_id(identifier: str) -> None:
    if not _MACHINE_ID.fullmatch(identifier):
        raise ValueError("Unexpected machine id from flyctl")


def assert_homogeneous_fly_machines(
    machines: Sequence[FlyMachine], *, app_name: str = "the app"
) -> FlyTargetSet:
    if not machines:
        raise ValueError(f"{app_name} has no Machines")
    if any(machine["state"] != "started" for machine in machines):
        raise ValueError(f"Every Machine in {app_name} must be started before rolling")
    versions: dict[str, str] = {}
    images: set[str] = set()
    identifiers = []
    for machine in machines:
        identifier = machine["id"]
        _require_machine_id(identifier)
        if not (image := machine["imageRef"]):
            raise ValueError(f"Machine {identifier} has no readable image ref")
        if not (version := machine["version"]):
            raise ValueError(f"Machine {identifier} has no configuration version")
        if identifier in versions:
            raise ValueError(f"Duplicate machine {identifier} in {app_name}")
        versions[identifier] = version
        identifiers.append(identifier)
        images.add(image)
    if len(images) != 1:
        raise ValueError(f"{app_name} Machines are running mixed builds")
    return {"ids": identifiers, "imageRef": images.pop(), "machineVersions": versions}


class FlyMachines:
    def __init__(self, app: str, runner: FlyCommandRunner | None = None) -> None:
        if not _APP_NAME.fullmatch(app):
            raise ValueError("A valid Fly app name is required")
        self.app = app
        self.run = runner if runner is not None else flyctl_runner()

    async def _invoke(self, args: tuple[str, ...]) -> str:
        result = await self.run(args)
        if result.status != 0:
            status = result.status if result.status is not None else "unknown"
            raise RuntimeError(f"flyctl {args[0]} {args[1]} failed (exit {status})")
        return result.stdout

    async def list(self) -> list[FlyMachine]:
        return parse_fly_machine_list(
            await self._invoke(("machine", "list", "--app", self.app, "--json"))
        )

    async def _operation(self, state: str, machine_id: str, *extra: str) -> None:
        _require_machine_id(machine_id)
        await self._invoke(("machine", state, machine_id, "--app", self.app, *extra))

    async def _state(self, machine_id: str) -> str | None:
        return next(
            (item["state"] for item in await self.list() if item["id"] == machine_id),
            None,
        )

    async def restart(
        self,
        machine_id: str,
        *,
        restart_budget_ms: float = 360_000,
        poll_ms: float = 5_000,
    ) -> bool:
        await self._operation("restart", machine_id)
        deadline = monotonic() + max(0, restart_budget_ms / 1000)
        interval = max(1, poll_ms) / 1000
        started = False
        while True:
            state = await self._state(machine_id)
            if state == "started":
                return True
            if not started and state in {"stopped", "suspended"}:
                await self._operation("start", machine_id)
                started = True
            remaining = deadline - monotonic()
            if remaining <= 0:
                return False
            await asyncio.sleep(min(interval, remaining))

    async def stop(self, machine_id: str, drain_ms: int) -> None:
        if drain_ms <= 0:
            return
        try:
            async with asyncio.timeout(drain_ms / 1000):
                await self._operation("stop", machine_id)
                while await self._state(machine_id) not in {
                    None,
                    "stopped",
                    "destroyed",
                }:
                    await asyncio.sleep(2)
        except TimeoutError:
            return

    async def destroy(self, machine_id: str) -> None:
        await self._operation("destroy", machine_id, "--force")


async def list_fly_machines(
    app: str, *, runner: FlyCommandRunner | None = None
) -> list[FlyMachine]:
    return await FlyMachines(app, runner).list()


async def restart_fly_machine(
    app: str,
    machine_id: str,
    *,
    runner: FlyCommandRunner | None = None,
    restart_budget_ms: float = 360_000,
    poll_ms: float = 5_000,
) -> bool:
    return await FlyMachines(app, runner).restart(
        machine_id, restart_budget_ms=restart_budget_ms, poll_ms=poll_ms
    )


class FlyInPlace:
    def __init__(
        self,
        app: str,
        *,
        is_serving: Callable[[str], Awaitable[bool]],
        runner: FlyCommandRunner | None = None,
        replace: Callable[[str], Awaitable[None]] | None = None,
        restore: Callable[[str], Awaitable[None]] | None = None,
        restart_budget_ms: float = 360_000,
        poll_ms: float = 5_000,
    ) -> None:
        self.name = f"fly:{app}"
        self._machines = FlyMachines(app, runner)
        self._is_serving = is_serving
        self._replace = replace
        self._restore = restore
        self._restart_budget_ms = restart_budget_ms
        self._poll_ms = poll_ms

    async def list(self) -> list[FlyMachine]:
        return await self._machines.list()

    async def is_serving(self, machine: FlyMachine) -> bool:
        return await self._is_serving(machine["id"])

    async def replace(self, machine: FlyMachine) -> None:
        if self._replace is not None:
            await self._replace(machine["id"])
        elif not await self._machines.restart(
            machine["id"],
            restart_budget_ms=self._restart_budget_ms,
            poll_ms=self._poll_ms,
        ):
            raise RuntimeError(
                f"Machine {machine['id']} did not become started after a restart"
            )

    async def restore(self, machine: FlyMachine) -> None:
        if self._restore is None:
            raise RuntimeError("No restore path was configured for the Fly rollout")
        await self._restore(machine["id"])


class FlyInstances:
    def __init__(
        self,
        app: str,
        *,
        launch: Callable[[int], Awaitable[FlyMachine]],
        is_serving: Callable[[FlyMachine], Awaitable[bool]],
        runner: FlyCommandRunner | None = None,
        join: Callable[[FlyMachine], Awaitable[None]] | None = None,
        leave: Callable[[FlyMachine], Awaitable[None]] | None = None,
        stop_budget_ms: int = 60_000,
    ) -> None:
        self.name = f"fly:{app}"
        self._machines = FlyMachines(app, runner)
        self._launch = launch
        self._is_serving = is_serving
        self._join = join
        self._leave = leave
        self._stop_budget_ms = stop_budget_ms

    async def list(self) -> list[FlyMachine]:
        return await self._machines.list()

    async def create(self, index: int) -> FlyMachine:
        machine = await self._launch(index)
        _require_machine_id(machine["id"])
        return machine

    async def wait_ready(self, machine: FlyMachine, timeout_ms: int) -> bool:
        try:
            async with asyncio.timeout(timeout_ms / 1000):
                return await self.is_serving(machine)
        except TimeoutError:
            return False

    async def is_serving(self, machine: FlyMachine) -> bool:
        return await self._is_serving(machine)

    async def join(self, machine: FlyMachine) -> None:
        if self._join is not None:
            await self._join(machine)

    async def leave(self, machine: FlyMachine) -> None:
        if self._leave is not None:
            await self._leave(machine)

    async def drain(self, machine: FlyMachine, drain_ms: int) -> None:
        await self._machines.stop(machine["id"], min(drain_ms, self._stop_budget_ms))

    async def destroy(self, machine: FlyMachine) -> None:
        await self._machines.destroy(machine["id"])
