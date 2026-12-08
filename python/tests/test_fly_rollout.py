"""Fly rollout commands and guarded target selection against protocol fixtures."""

import json
from shlex import quote

import pytest
from molecule_api.bonds.default_rollout import run_grow_then_shrink, run_in_place
from molecule_api.bonds.fly_rollout import (
    FlyCommandResult,
    FlyInPlace,
    FlyInstances,
    assert_homogeneous_fly_machines,
    flyctl_runner,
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


async def test_fly_adapters_match_original_cli_and_callbacks(
    tmp_path, run_original_provider
):
    old, other, fresh = _machine(FIRST), _machine(SECOND), _machine(NEW)
    old["config"]["services"].append({"checks": {"invalid": True}})
    fleet_listing = json.dumps([old, other])
    cli = tmp_path / "flyctl"
    cli.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "machine" ] && [ "$2" = "list" ] && [ "$4" = "fixture-machines" ]; then\n'
        f"  printf '%s\\n' {quote(fleet_listing)}\n"
        "  exit 0\n"
        "fi\n"
        "printf '%s\\n' 'private fixture diagnostic' >&2\n"
        "exit 8\n",
        encoding="utf-8",
    )
    cli.chmod(0o700)
    durations = ["1h30m1s500ms", "500ms", "1s-extraneous", "1s\n", None]
    reference = await run_original_provider(
        "bonds/deploy-rollout/fly",
        """
        process.env.PATH = data.bin + ':' + process.env.PATH;
        const list = await provider.listFlyMachines({app:data.app});
        const target = provider.assertHomogeneousFlyMachines(list);
        let denied;
        try { await provider.listFlyMachines({app:'missing-fixture'}); } catch(error) { denied = error.message; }
        const refused = {};
        for (const [key, value] of [['duplicate',[list[0],list[0]]],['invalid-app','--app']]) {
          try {
            if (key === 'duplicate') provider.assertHomogeneousFlyMachines(value);
            else await provider.listFlyMachines({app:value});
          } catch(error) { refused[key] = true; }
        }
        const calls = [];
        let state = 'started';
        const run = async args => {
          calls.push(args);
          if (args[1] === 'restart') state = 'suspended';
          if (args[1] === 'start') state = 'started';
          if (args[1] === 'stop') state = 'stopped';
          return {status:0,stdout:args[1] === 'list' ? JSON.stringify([{...data.old,state}]) : ''};
        };
        const restarted = await provider.restartFlyMachine({app:data.app,run,restartBudgetMs:100,pollMs:1},list[0].id);
        const options = {app:data.app,run};
        const grow = provider.createFlyInstanceProvider({...options,
          launch:async index=>{calls.push(['launch',index]);return provider.parseFlyMachineList(JSON.stringify([data.fresh]))[0];},
          isServing:async machine=>{calls.push(['probe',machine.id]);return true;},
          join:async machine=>{calls.push(['join',machine.id]);},
          leave:async machine=>{calls.push(['leave',machine.id]);}});
        const fresh = await grow.create(0);
        const healthy = await grow.waitReady(fresh,100);
        await grow.join(fresh);
        await grow.leave(list[0]);
        await grow.drain(list[0],0);
        await grow.drain(list[0],100);
        await grow.destroy(list[0]);
        const place = provider.createFlyInPlaceProvider({...options,isServing:async()=>true,
          replace:async id=>{calls.push(['replace',id]);},
          restore:async id=>{calls.push(['restore',id]);}});
        await place.replace(fresh);
        await place.restore(fresh);
        const durations = data.durations.map(provider.parseFlyDurationMs);
        process.stdout.write(JSON.stringify({list,target,denied,refused,restarted,healthy,calls,durations}));
        """,
        {
            "app": APP,
            "bin": str(tmp_path),
            "old": old,
            "fresh": fresh,
            "durations": durations,
        },
    )
    executable = flyctl_runner(executable=str(cli))
    listing = await list_fly_machines(APP, runner=executable)
    with pytest.raises(RuntimeError, match=r"exit 8") as denied:
        await list_fly_machines("missing-fixture", runner=executable)
    with pytest.raises(ValueError, match="Duplicate machine"):
        assert_homogeneous_fly_machines([listing[0], listing[0]])
    with pytest.raises(ValueError, match="valid Fly app"):
        await list_fly_machines("--app", runner=executable)

    calls = []
    state = "started"

    async def run(args):
        nonlocal state
        calls.append(list(args))
        state = {"restart": "suspended", "start": "started", "stop": "stopped"}.get(
            args[1], state
        )
        return FlyCommandResult(
            0, json.dumps([{**old, "state": state}]) if args[1] == "list" else ""
        )

    restarted = await restart_fly_machine(
        APP, FIRST, runner=run, restart_budget_ms=100, poll_ms=1
    )

    async def launch(index):
        calls.append(["launch", index])
        return parse_fly_machine_list(json.dumps([fresh]))[0]

    def operation(step):
        async def record(machine):
            calls.append([step, machine if isinstance(machine, str) else machine["id"]])
            return True

        return record

    grow = FlyInstances(
        APP,
        launch=launch,
        is_serving=operation("probe"),
        join=operation("join"),
        leave=operation("leave"),
        runner=run,
    )
    new_machine = await grow.create(0)
    healthy = await grow.wait_ready(new_machine, 100)
    await grow.join(new_machine)
    await grow.leave(listing[0])
    await grow.drain(listing[0], 0)
    await grow.drain(listing[0], 100)
    await grow.destroy(listing[0])
    place = FlyInPlace(
        APP,
        is_serving=operation("probe"),
        replace=operation("replace"),
        restore=operation("restore"),
        runner=run,
    )
    await place.replace(new_machine)
    await place.restore(new_machine)
    assert reference == {
        "list": listing,
        "target": assert_homogeneous_fly_machines(listing),
        "denied": str(denied.value),
        "refused": {"duplicate": True, "invalid-app": True},
        "restarted": restarted,
        "healthy": healthy,
        "calls": calls,
        "durations": [parse_fly_duration_ms(value) for value in durations],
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
