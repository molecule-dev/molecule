"""Read and update the shared .molecule/staging.json project state."""

import json
import os
import sys
from asyncio import to_thread
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal, NotRequired, TypedDict, cast

from molecule_api.staging import EnvironmentUrls, PortRange


class EnvironmentPorts(TypedDict, total=False):
    api: int
    app: int
    db: int


class AllocatedPorts(TypedDict):
    api: int
    app: int
    db: int


class StagingEnvironmentRecord(TypedDict):
    slug: str
    branch: str
    driver: str
    createdAt: str
    updatedAt: str
    urls: EnvironmentUrls
    ports: EnvironmentPorts
    status: Literal["running", "stopped", "error", "creating", "destroying"]
    driverMeta: NotRequired[dict[str, object]]


class StagingState(TypedDict):
    version: Literal[1]
    environments: dict[str, StagingEnvironmentRecord]


def state_path(project_path: str | Path) -> Path:
    return Path(project_path) / ".molecule" / "staging.json"


@contextmanager
def _locked(path: Path) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a+b") as lock:
        if sys.platform == "win32":
            import msvcrt

            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _load(path: Path) -> StagingState:
    try:
        current = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"version": 1, "environments": {}}
    if (
        not isinstance(current, dict)
        or current.get("version") != 1
        or not isinstance(current.get("environments"), dict)
    ):
        return {"version": 1, "environments": {}}
    return cast(StagingState, current)


def _save(path: Path, state: StagingState) -> None:
    temp = None
    try:
        with NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=".staging-",
            delete=False,
        ) as output:
            temp = Path(output.name)
            output.write(json.dumps(state, ensure_ascii=False, indent=2) + "\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


async def load_state(project_path: str | Path) -> StagingState:
    return await to_thread(_load, state_path(project_path))


def _replace(path: Path, state: StagingState) -> None:
    with _locked(path):
        _save(path, state)


async def save_state(project_path: str | Path, state: StagingState) -> None:
    await to_thread(_replace, state_path(project_path), state)


def _mutate(
    path: Path, change: Callable[[dict[str, StagingEnvironmentRecord]], object]
) -> None:
    with _locked(path):
        state = _load(path)
        change(state["environments"])
        _save(path, state)


async def add_environment(
    project_path: str | Path, record: StagingEnvironmentRecord
) -> None:
    await to_thread(
        _mutate,
        state_path(project_path),
        lambda entries: entries.update({record["slug"]: record}),
    )


async def remove_environment(project_path: str | Path, slug: str) -> None:
    await to_thread(
        _mutate, state_path(project_path), lambda entries: entries.pop(slug, None)
    )


async def get_environment(
    project_path: str | Path, slug: str
) -> StagingEnvironmentRecord | None:
    return (await load_state(project_path))["environments"].get(slug)


async def list_environments(project_path: str | Path) -> list[StagingEnvironmentRecord]:
    return list((await load_state(project_path))["environments"].values())


async def allocate_port(
    project_path: str | Path, port_range: PortRange
) -> AllocatedPorts:
    reserved = {
        port
        for env in await list_environments(project_path)
        for port in env["ports"].values()
    }
    start, end = port_range["start"], port_range["end"]
    free = (port for port in range(start, end + 1) if port not in reserved)
    try:
        return {"api": next(free), "app": next(free), "db": next(free)}
    except StopIteration:
        raise ValueError(
            f"No free ports available in range {start}-{end}. Tear down unused staging environments with 'mlcl stage down'."
        ) from None
