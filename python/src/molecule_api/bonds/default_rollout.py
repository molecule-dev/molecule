"""Bounded rolling deployment strategies and rollback for Molecule instances."""

import asyncio
import math
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from inspect import isawaitable
from time import monotonic
from typing import Any, Literal, NoReturn

from molecule_api.deploy_rollout import (
    InPlaceRolloutOptions,
    InPlaceRolloutOutcome,
    RolloutCancelProbe,
    RolloutFailure,
    RolloutInstance,
    RolloutLog,
    RolloutOptions,
    RolloutOutcome,
    RolloutPolicy,
    RolloutSleep,
    RolloutStep,
)

DEFAULT_ROLLOUT_DRAIN_MS = 25_000
DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS = 120_000
DEFAULT_SOAK_PROBE_MS = 2_000
DEFAULT_MIN_HEALTHY = 1


@dataclass(frozen=True)
class ResolvedRolloutPolicy:
    replicas: int
    min_healthy: int
    soak_ms: float
    soak_probe_ms: int
    soak_grace_ms: int
    drain_ms: int
    readiness_timeout_ms: int
    rollback: Literal["reverse", "none"]
    resume: bool


def resolve_rollout_policy(
    policy: RolloutPolicy | None, instance_count: int
) -> ResolvedRolloutPolicy:
    policy = policy or {}
    soak_ms = max(0.0, policy.get("soakMs", 0))
    unavailable = policy.get("maxUnavailable")
    floor = (
        DEFAULT_MIN_HEALTHY
        if unavailable is None
        else instance_count - max(0, math.floor(unavailable))
    )
    return ResolvedRolloutPolicy(
        replicas=max(1, math.floor(policy.get("replicas", instance_count))),
        min_healthy=max(1, math.floor(policy.get("minHealthy", floor))),
        soak_ms=soak_ms,
        soak_probe_ms=max(
            1, math.floor(policy.get("soakProbeMs", DEFAULT_SOAK_PROBE_MS))
        ),
        soak_grace_ms=max(1, math.floor(policy.get("soakGraceMs", soak_ms + 60_000))),
        drain_ms=max(0, math.floor(policy.get("drainMs", DEFAULT_ROLLOUT_DRAIN_MS))),
        readiness_timeout_ms=max(
            1,
            math.floor(
                policy.get("readinessTimeoutMs", DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS)
            ),
        ),
        rollback=policy.get("rollback", "reverse"),
        resume=policy.get("resume", True),
    )


class RolloutAbortedError(RuntimeError):
    error_key = "deploy-rollout.error.aborted"

    def __init__(
        self,
        message: str,
        *,
        role: RolloutStep,
        failed: str | None = None,
        rolled_back: list[str] | None = None,
        rollback_failures: list[RolloutFailure[Any]] | None = None,
        outcome: RolloutOutcome[Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.role = role
        self.failed = failed
        self.rolled_back = rolled_back if rolled_back is not None else []
        self.rollback_failures = (
            rollback_failures if rollback_failures is not None else []
        )
        self.outcome = outcome


async def _sleep(ms: float) -> None:
    await asyncio.sleep(ms / 1000)


def _now() -> float:
    return monotonic() * 1000


async def _cancelled(probe: RolloutCancelProbe | None) -> bool:
    if probe is None:
        return False
    try:
        result = probe()
        return bool(await result) if isawaitable(result) else bool(result)
    except Exception:  # noqa: BLE001 - a status reporting failure cannot cancel an otherwise healthy rollout
        return False


async def _log(sink: RolloutLog | None, message: str) -> None:
    if sink is None:
        return
    try:
        if isawaitable(result := sink(message)):
            await result
    except Exception:  # noqa: BLE001 - progress output must not interrupt a rollout
        return


async def _is_serving[I: RolloutInstance](
    probe: Callable[[I], Awaitable[bool]], instance: I, timeout_ms: float
) -> bool:
    try:
        async with asyncio.timeout(timeout_ms / 1000):
            return (await probe(instance)) is True
    except Exception:  # noqa: BLE001 - probe errors mean no evidence of readiness
        return False


async def _soak[I: RolloutInstance](
    instance: I,
    probe: Callable[[I], Awaitable[bool]],
    policy: ResolvedRolloutPolicy,
    *,
    now: Callable[[], float],
    sleep: RolloutSleep,
    log: RolloutLog | None,
) -> bool:
    deadline = now() + policy.soak_grace_ms
    healthy_since = None
    while True:
        healthy = await _is_serving(
            probe, instance, min(policy.soak_probe_ms, max(1, deadline - now()))
        )
        at = now()
        if healthy:
            if healthy_since is None:
                healthy_since = at
            if at - healthy_since >= policy.soak_ms:
                await _log(
                    log, f"Instance {instance['id']} completed the readiness soak."
                )
                return True
        elif healthy_since is not None:
            await _log(
                log,
                f"Instance {instance['id']} stopped answering. Restarting its soak window.",
            )
            healthy_since = None
        if at >= deadline:
            return False
        await sleep(max(1, min(policy.soak_probe_ms, deadline - at)))


async def run_grow_then_shrink[I: RolloutInstance](
    options: RolloutOptions[I],
) -> RolloutOutcome[I]:
    provider = options["provider"]
    current = list(options.get("current", ()))
    policy = resolve_rollout_policy(options.get("policy"), len(current) or 1)
    log, sleep, now = (
        options.get("log"),
        options.get("sleep", _sleep),
        options.get("now", _now),
    )
    cancellation = options.get("isCancelled")
    created: list[I] = []
    joined: list[I] = []
    possibly_joined: set[str] = set()
    retired: list[I] = []
    failures: list[RolloutFailure[I]] = []
    probe = getattr(provider, "is_serving", None)
    list_instances = getattr(provider, "list", None)
    if policy.soak_ms and not callable(probe):
        raise ValueError("soakMs requires provider.is_serving")

    def outcome(status: Literal["completed", "aborted"]) -> RolloutOutcome[I]:
        return {
            "status": status,
            "created": created.copy(),
            "upstreams": joined.copy(),
            "retired": retired.copy(),
            "failures": failures.copy(),
            "rolledBack": [],
            "rollbackFailures": [],
        }

    async def clean_up() -> tuple[list[str], list[RolloutFailure[I]]]:
        restored = []
        errors: list[RolloutFailure[I]] = []
        for instance in reversed(created):
            if instance["id"] in possibly_joined:
                try:
                    await provider.leave(instance)
                except Exception as error:  # noqa: BLE001 - a routing cleanup failure must not prevent resource cleanup
                    errors.append(
                        {"instance": instance, "step": "leave", "error": error}
                    )
            try:
                await provider.destroy(instance)
            except Exception as error:  # noqa: BLE001 - try to clean up every newly created instance
                errors.append({"instance": instance, "step": "destroy", "error": error})
            else:
                restored.append(instance["id"])
        return restored, errors

    async def abort(
        role: RolloutStep, message: str, cause: Exception | None = None
    ) -> NoReturn:
        restored, errors = await clean_up()
        error = RolloutAbortedError(
            message,
            role=role,
            rolled_back=restored,
            rollback_failures=errors,
            outcome=outcome("aborted"),
        )
        raise error from cause

    if policy.resume and callable(list_instances):
        try:
            listed: list[I] = await list_instances()
            if len(listed) == policy.replicas and len(
                {item["id"] for item in listed if item["id"]}
            ) == len(listed):
                all_serving = True
                if callable(probe):
                    for item in listed:
                        if not await _is_serving(
                            probe, item, policy.readiness_timeout_ms
                        ):
                            all_serving = False
                            break
                if all_serving:
                    joined.extend(listed)
                    await _log(
                        log,
                        f"Rollout is already complete with {len(listed)} serving instances.",
                    )
                    return outcome("completed")
        except Exception as error:  # noqa: BLE001 - enumeration is optional and can fail independently
            await _log(
                log, f"Could not list current instances ({type(error).__name__})."
            )

    try:
        for index in range(policy.replicas - 1):
            if await _cancelled(cancellation):
                await abort(
                    "cancelled",
                    "The deploy was cancelled before all copies were started.",
                )
            try:
                instance = await provider.create(index)
            except Exception as error:  # noqa: BLE001 - report the failed provisioning step
                await abort("create", f"Could not start copy {index + 2}.", error)
            created.append(instance)
            try:
                async with asyncio.timeout(policy.readiness_timeout_ms / 1000):
                    ready = await provider.wait_ready(
                        instance, policy.readiness_timeout_ms
                    )
            except Exception as error:  # noqa: BLE001 - report the failed readiness step
                await abort("ready", f"Copy {index + 2} did not become ready.", error)
            if not ready:
                await abort("ready", f"Copy {index + 2} did not become ready in time.")
            possibly_joined.add(instance["id"])
            try:
                await provider.join(instance)
            except Exception as error:  # noqa: BLE001 - report the failed routing step and restore the old set
                await abort("join", f"Copy {index + 2} could not join the edge.", error)
            joined.append(instance)
            if (
                policy.soak_ms
                and callable(probe)
                and not await _soak(
                    instance, probe, policy, now=now, sleep=sleep, log=log
                )
            ):
                await abort(
                    "ready", f"Copy {index + 2} did not stay healthy through its soak."
                )
            await _log(log, f"Copy {index + 2} is ready and serving.")
        if await _cancelled(cancellation):
            await abort(
                "cancelled",
                "The deploy was cancelled before retiring the old instances.",
            )
    except asyncio.CancelledError:
        await asyncio.shield(clean_up())
        raise

    if not joined:
        return outcome("completed")
    capacity = len(joined) + int(options.get("primaryServing", False))
    if current and capacity < policy.min_healthy:
        await abort(
            "capacity",
            f"Retiring the old set would leave {capacity} healthy instances, below the floor of {policy.min_healthy}.",
        )
    for old in current:
        try:
            await provider.leave(old)
        except Exception as error:  # noqa: BLE001 - continue independent retirement steps
            failures.append({"instance": old, "step": "leave", "error": error})
        try:
            async with asyncio.timeout(policy.drain_ms / 1000):
                await provider.drain(old, policy.drain_ms)
        except Exception as error:  # noqa: BLE001 - a drain deadline does not block retirement
            failures.append({"instance": old, "step": "drain", "error": error})
        try:
            await provider.destroy(old)
        except Exception as error:  # noqa: BLE001 - continue retiring other old copies
            failures.append({"instance": old, "step": "destroy", "error": error})
        else:
            retired.append(old)
    return outcome("completed")


async def run_in_place[I: RolloutInstance](
    options: InPlaceRolloutOptions[I],
) -> InPlaceRolloutOutcome[I]:
    provider = options.get("provider")
    machines = list(options.get("machines", ()))
    if not machines and provider is not None:
        machines = await provider.list()
    if not machines:
        raise ValueError("run_in_place: no instances to roll")
    ids = {machine["id"] for machine in machines}
    if len(ids) != len(machines) or "" in ids:
        raise ValueError(
            "run_in_place: missing or duplicate instance id in the target list"
        )
    policy = replace(
        resolve_rollout_policy(options.get("policy"), len(machines)),
        replicas=len(machines),
    )
    log, sleep, now = (
        options.get("log"),
        options.get("sleep", _sleep),
        options.get("now", _now),
    )
    between = max(0, math.floor(options.get("betweenMs", 0)))
    supplied_probe = options.get("probeServing")
    apply = options.get("apply") or (provider.replace if provider else None)
    restore = options.get("rollback") or (provider.restore if provider else None)
    if (
        (policy.soak_ms or len(machines) > 1)
        and supplied_probe is None
        and provider is None
    ):
        raise ValueError(
            "run_in_place: probeServing is required for a soak or a multi-instance rollout"
        )
    if apply is None:
        raise ValueError("run_in_place: supply an apply callback or a provider")
    if restore is None and policy.rollback == "reverse":
        raise ValueError("run_in_place: supply a rollback callback or a provider")

    async def probe(machine: I) -> bool:
        if supplied_probe is not None:
            return await supplied_probe(machine["id"])
        return await provider.is_serving(machine) if provider is not None else False

    touched: list[I] = []
    applied: list[str] = []

    async def restore_touched() -> tuple[list[str], list[RolloutFailure[I]]]:
        restored = []
        errors: list[RolloutFailure[I]] = []
        if restore is not None and policy.rollback == "reverse":
            for machine in reversed(touched):
                try:
                    await _log(
                        log,
                        f"Restoring instance {machine['id']} to its previous build.",
                    )
                    await restore(machine)
                except Exception as error:  # noqa: BLE001 - try every rollback even after one fails
                    errors.append(
                        {"instance": machine, "step": "restore", "error": error}
                    )
                else:
                    restored.append(machine["id"])
        return restored, errors

    async def abort(
        role: RolloutStep,
        message: str,
        failed: str | None = None,
        cause: Exception | None = None,
    ) -> NoReturn:
        restored, errors = await restore_touched()
        raise RolloutAbortedError(
            message,
            role=role,
            failed=failed,
            rolled_back=restored,
            rollback_failures=errors,
        ) from cause

    try:
        for index, machine in enumerate(machines):
            key = machine["id"]
            if await _cancelled(options.get("isCancelled")):
                await abort(
                    "cancelled", "The rollout was cancelled before the next instance."
                )
            if len(machines) > 1:
                serving = 0
                for other in machines:
                    if other["id"] != key and await _is_serving(
                        probe, other, policy.readiness_timeout_ms
                    ):
                        serving += 1
                floor = min(policy.min_healthy, len(machines) - 1)
                if serving < floor:
                    await abort(
                        "capacity",
                        f"Refusing to change instance {key}. {serving} siblings are serving and {floor} are required.",
                        key,
                    )
                await _log(
                    log, f"Instance {key} has {serving} other serving instances."
                )
            touched.append(machine)
            try:
                await apply(machine)
            except Exception as error:  # noqa: BLE001 - a replacement can fail after making a partial change
                await abort(
                    "replace", f"Instance {key} could not be changed.", key, error
                )
            if policy.soak_ms and not await _soak(
                machine, probe, policy, now=now, sleep=sleep, log=log
            ):
                await abort(
                    "ready",
                    f"Instance {key} did not stay healthy through its soak.",
                    key,
                )
            applied.append(key)
            if between and index < len(machines) - 1:
                await sleep(between)
    except asyncio.CancelledError:
        await asyncio.shield(restore_touched())
        raise
    return {"applied": applied, "instances": machines}


class DefaultRollout:
    name = "default"
    run = staticmethod(run_grow_then_shrink)
    run_in_place = staticmethod(run_in_place)


def describe_rollout_result(
    outcome: Mapping[str, Sequence[RolloutInstance]], replicas: int
) -> str | None:
    if replicas <= 1:
        return None
    retired = len(outcome["retired"])
    copies = "copy" if retired == 1 else "copies"
    return f"Running {replicas} copies of this app. Replaced {retired} old {copies} one at a time. Each was told to finish its requests first."
