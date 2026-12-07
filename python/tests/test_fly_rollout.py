"""Fly rollout commands and guarded target selection against protocol fixtures."""

import json

import pytest

from molecule_api.bonds.default_rollout import run_grow_then_shrink, run_in_place
from molecule_api.bonds.fly_rollout import (
    FlyCommandResult,
    FlyInPlace,
    FlyInstances,
    assert_homogeneous_fly_machines,
    list_fly_machines,
    parse_fly_duration_ms,
    parse_fly_machine_list,
    restart_fly_machine,
)

FIRST = "a" * 14
SECOND = "b" * 14
NEW = "c" * 14
APP = "fixture-machines"


def _machine(identifier: str, state: str = "started", version: str = "version-1"):
    return {
        "id": identifier,
        "state": state,
        "instance_id": version,
        "config": {
            "image": {
                "registry": "registry.fly.io",
                "repository": APP,
                "digest": "sha256:fixture",
            },
            "services": [
                {"checks": [{"grace_period": "30s"}]},
                {"checks": [{"grace_period": "1m500ms"}]},
            ],
        },
    }


def test_fly_machine_parser_preserves_versions_digests_and_grace():
    raw = [_machine(FIRST), _machine(SECOND, version="older-config")]
    second = raw[1]
    second["image_ref"] = second.pop("config")["image"]
    results = parse_fly_machine_list(json.dumps(raw))
    assert results[0]["gracePeriodMs"] == 60_500 and results[1]["gracePeriodMs"] == 0
    assert assert_homogeneous_fly_machines(results) == {
        "ids": [FIRST, SECOND],
        "imageRef": "registry.fly.io/fixture-machines@sha256:fixture",
        "machineVersions": {FIRST: "version-1", SECOND: "older-config"},
    }
    assert parse_fly_duration_ms("1h30m1s500ms") == 5_401_500
    assert parse_fly_duration_ms("unknown") == 0 and parse_fly_duration_ms(None) == 0
    with pytest.raises(TypeError, match="array"):
        parse_fly_machine_list("{}")
    with pytest.raises(ValueError, match="parse"):
        parse_fly_machine_list("broken JSON")
    for field, value, message in (
        ("state", "stopped", "started"),
        ("id", "malformed", "machine id"),
        ("imageRef", None, "readable image"),
        ("version", None, "configuration version"),
        ("imageRef", "other:image", "mixed builds"),
        ("id", FIRST, "Duplicate machine"),
    ):
        with pytest.raises(ValueError, match=message):
            assert_homogeneous_fly_machines([results[0], {**results[1], field: value}])


async def test_fly_restarts_parked_machine_and_does_not_surface_cli_output():
    calls = []
    responses = iter(
        [
            FlyCommandResult(0),
            FlyCommandResult(0, json.dumps([_machine(FIRST, "suspended")])),
            FlyCommandResult(0),
            FlyCommandResult(0, json.dumps([_machine(FIRST)])),
        ]
    )

    async def run(args):
        calls.append(tuple(args))
        return next(responses)

    assert await restart_fly_machine(
        APP, FIRST, runner=run, poll_ms=1, restart_budget_ms=100
    )
    assert calls == [
        ("machine", "restart", FIRST, "--app", APP),
        ("machine", "list", "--app", APP, "--json"),
        ("machine", "start", FIRST, "--app", APP),
        ("machine", "list", "--app", APP, "--json"),
    ]
    error = FlyCommandResult(8, stderr="sensitive diagnostic fixture")

    async def denied(_):
        return error

    with pytest.raises(RuntimeError, match="exit 8") as failure:
        await list_fly_machines(APP, runner=denied)
    assert "sensitive" not in str(failure.value)
    with pytest.raises(ValueError, match="machine id"):
        await restart_fly_machine(APP, "--app", runner=denied)


async def test_fly_in_place_adapter_drives_ordered_replacements():
    changed = []
    restored = []

    async def run(_):
        return FlyCommandResult(0, json.dumps([_machine(FIRST), _machine(SECOND)]))

    async def replace_machine(identifier):
        changed.append(identifier)
        if identifier == SECOND:
            raise ValueError("mock update failure")

    async def restore(identifier):
        restored.append(identifier)

    async def healthy(_):
        return True

    provider = FlyInPlace(
        APP, runner=run, is_serving=healthy, replace=replace_machine, restore=restore
    )
    from molecule_api.bonds.default_rollout import RolloutAbortedError

    with pytest.raises(RolloutAbortedError) as aborted:
        await run_in_place({"provider": provider})
    assert aborted.value.rolled_back == restored == [SECOND, FIRST]
    assert changed == [FIRST, SECOND]


async def test_fly_grow_drains_and_destroys_only_the_old_machine():
    old = parse_fly_machine_list(json.dumps([_machine(FIRST)]))[0]
    fresh = parse_fly_machine_list(json.dumps([_machine(NEW)]))[0]
    calls = []
    halted = False

    async def run(args):
        nonlocal halted
        calls.append(tuple(args))
        if args[1] == "list":
            listing = [_machine(FIRST, "stopped" if halted else "started")]
            return FlyCommandResult(0, json.dumps(listing))
        if args[1] == "stop":
            halted = True
        return FlyCommandResult(0)

    async def launch(index):
        calls.append(("launch", index))
        return fresh

    async def serving(machine):
        calls.append(("probe", machine["id"]))
        return machine == fresh

    async def join(machine):
        calls.append(("join", machine["id"]))

    async def leave(machine):
        calls.append(("leave", machine["id"]))

    provider = FlyInstances(
        APP, launch=launch, is_serving=serving, join=join, leave=leave, runner=run
    )
    result = await run_grow_then_shrink(
        {"provider": provider, "current": [old], "policy": {"replicas": 2}}
    )
    assert result["created"] == [fresh] and result["retired"] == [old]
    assert calls[-6:] == [
        ("probe", NEW),
        ("join", NEW),
        ("leave", FIRST),
        ("machine", "stop", FIRST, "--app", APP),
        ("machine", "list", "--app", APP, "--json"),
        ("machine", "destroy", FIRST, "--app", APP, "--force"),
    ]
