"""Rollout capacity, health windows, cancellation, and rollback contracts."""

from types import SimpleNamespace

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.default_rollout import (
    DEFAULT_ROLLOUT_DRAIN_MS,
    DefaultRollout,
    RolloutAbortedError,
    describe_rollout_result,
    resolve_rollout_policy,
    run_grow_then_shrink,
    run_in_place,
)
from molecule_api.deploy_rollout import DeployRollout


class GrowthFleet:
    def __init__(self, serving=()):
        self.calls = []
        self.serving = set(serving)
        self.provisioned = set(serving)
        self.ready = True
        self.listed = None
        self.create_fails = False
        self.fail_drain = set()
        self.fail_destroy = set()
        self.minimum_serving = len(self.serving)

    async def list(self):
        if self.listed is None:
            raise RuntimeError("listing fixture")
        return [{"id": name} for name in self.listed]

    async def create(self, index):
        name = f"new-{index}"
        self.calls.append(("create", name))
        if self.create_fails:
            raise RuntimeError("provisioning fixture")
        self.provisioned.add(name)
        return {"id": name, "upstreamUrl": f"https://{name}.fixture.test"}

    async def wait_ready(self, instance, timeout):
        self.calls.append(("ready", instance["id"], timeout))
        return self.ready

    async def is_serving(self, instance):
        return instance["id"] in self.serving

    async def join(self, instance):
        self.calls.append(("join", instance["id"]))
        self.serving.add(instance["id"])

    async def leave(self, instance):
        self.calls.append(("leave", instance["id"]))
        self.serving.discard(instance["id"])
        self.minimum_serving = min(self.minimum_serving, len(self.serving))

    async def drain(self, instance, budget):
        self.calls.append(("drain", instance["id"], budget))
        if instance["id"] in self.fail_drain:
            raise RuntimeError("drain fixture")

    async def destroy(self, instance):
        self.calls.append(("destroy", instance["id"]))
        if instance["id"] in self.fail_destroy:
            raise RuntimeError("destroy fixture")
        self.provisioned.discard(instance["id"])


def _instances(*names):
    return [{"id": name} for name in names]


async def test_rollout_matches_original_cutover_and_rollback(run_original_provider):
    cases = [
        "ready",
        "capacity",
        "partial-join",
        "destroy",
        "cancel",
        "reverse",
        "none",
    ]
    reference = await run_original_provider(
        "bonds/deploy-rollout/default",
        """
        const results = {};
        const failureKeys = failures => failures.map(({step,instance}) => [step,instance.id]);
        for (const mode of data.cases) {
          const calls = [];
          const state = new Set(['old-a','old-b']);
          const invoke = (step, id) => {
            calls.push([step,id]);
            if (step === 'join') state.add(id);
            if ((mode === 'partial-join' && ['join','destroy'].includes(step)) ||
                (mode === 'destroy' && step === 'destroy' && id === 'old-a') ||
                (['reverse','none'].includes(mode) && step === 'replace' && id === 'second') ||
                (mode === 'reverse' && step === 'restore' && id === 'second')) {
              throw Error('fixture failure');
            }
            if (step === 'leave' || step === 'destroy') state.delete(id);
          };
          const fleet = {
            async create(index) { const id = 'new-'+index; invoke('create',id); return {id}; },
            async waitReady({id}) { invoke('ready',id); return true; },
            async join({id}) { invoke('join',id); }, async leave({id}) { invoke('leave',id); },
            async drain({id}) { invoke('drain',id); }, async destroy({id}) { invoke('destroy',id); },
          };
          let rolled, errors, role, failed, retired, summary;
          try {
            if (['cancel','reverse','none'].includes(mode)) {
              await provider.runInPlace({machines:[{id:'first'},{id:'second'},{id:'third'}],
                apply:async({id})=>invoke('replace',id), rollback:async({id})=>invoke('restore',id),
                probeServing:async()=>true, isCancelled:()=>mode==='cancel' && calls.length>0,
                policy:{rollback:mode==='none'?'none':'reverse'}});
            } else {
              const result = await provider.runGrowThenShrink({provider:fleet,
                current:[{id:'old-a'},{id:'old-b'}],
                policy:{replicas:mode==='capacity'?2:3,minHealthy:2}});
              retired = result.retired.map(item=>item.id);
              errors = failureKeys(result.failures);
              summary = provider.describeRolloutResult(result,3);
            }
          } catch (error) {
            ({role,failed,rolledBack:rolled} = error);
            errors = failureKeys(error.rollbackFailures);
          }
          results[mode] = {calls,serving:[...state].sort(),role:role??null,failed:failed??null,
            rolled:rolled??null,errors,retired:retired??null,summary:summary??null};
        }
        process.stdout.write(JSON.stringify(results));
        """,
        {"cases": cases},
    )

    async def scenario(mode):
        calls = []
        serving = {"old-a", "old-b"}

        def invoke(step, identifier):
            calls.append([step, identifier])
            if step == "join":
                serving.add(identifier)
            if (
                mode == "partial-join"
                and step in {"join", "destroy"}
                or (mode, step, identifier) == ("destroy", "destroy", "old-a")
                or mode in {"reverse", "none"}
                and (step, identifier) == ("replace", "second")
                or (mode, step, identifier) == ("reverse", "restore", "second")
            ):
                raise RuntimeError("fixture failure")
            if step in {"leave", "destroy"}:
                serving.discard(identifier)

        async def create(index):
            identifier = f"new-{index}"
            invoke("create", identifier)
            return {"id": identifier}

        def action(step):
            async def run(instance, *_):
                invoke(step, instance["id"])
                return True

            return run

        async def probe(_):
            return True

        fleet = SimpleNamespace(
            create=create,
            wait_ready=action("ready"),
            **{step: action(step) for step in ("join", "leave", "drain", "destroy")},
        )
        row = {
            "role": None,
            "failed": None,
            "rolled": None,
            "retired": None,
            "summary": None,
        }
        try:
            if mode in {"cancel", "reverse", "none"}:
                await run_in_place(
                    {
                        "machines": _instances("first", "second", "third"),
                        "apply": action("replace"),
                        "rollback": action("restore"),
                        "probeServing": probe,
                        "isCancelled": lambda: mode == "cancel" and bool(calls),
                        "policy": {"rollback": "none" if mode == "none" else "reverse"},
                    }
                )
            else:
                result = await run_grow_then_shrink(
                    {
                        "provider": fleet,
                        "current": _instances("old-a", "old-b"),
                        "policy": {
                            "replicas": 2 if mode == "capacity" else 3,
                            "minHealthy": 2,
                        },
                    }
                )
                row.update(
                    retired=[item["id"] for item in result["retired"]],
                    summary=describe_rollout_result(result, 3),
                )
                errors = result["failures"]
        except RolloutAbortedError as error:
            row.update(role=error.role, failed=error.failed, rolled=error.rolled_back)
            errors = error.rollback_failures
        return dict(
            row,
            calls=calls,
            serving=sorted(serving),
            errors=[[failure["step"], failure["instance"]["id"]] for failure in errors],
        )

    assert {mode: await scenario(mode) for mode in cases} == reference


async def test_rollout_bond_is_app_scoped_and_retires_only_after_new_instances_join():
    first, second = DeployRollout(BondRegistry()), DeployRollout(BondRegistry())
    assert not first.has_provider()
    with pytest.raises(LookupError, match="No deploy-rollout provider"):
        first.get_provider()
    first.set_provider(DefaultRollout())
    assert first.has_provider() and not second.has_provider()
    fleet = GrowthFleet(["old-a", "old-b"])
    result = await first.run_rollout(
        {
            "provider": fleet,
            "current": _instances("old-a", "old-b"),
            "policy": {"replicas": 3, "minHealthy": 2, "readinessTimeoutMs": 77},
        }
    )
    assert result["status"] == "completed"
    assert fleet.calls == [
        ("create", "new-0"),
        ("ready", "new-0", 77),
        ("join", "new-0"),
        ("create", "new-1"),
        ("ready", "new-1", 77),
        ("join", "new-1"),
        ("leave", "old-a"),
        ("drain", "old-a", DEFAULT_ROLLOUT_DRAIN_MS),
        ("destroy", "old-a"),
        ("leave", "old-b"),
        ("drain", "old-b", DEFAULT_ROLLOUT_DRAIN_MS),
        ("destroy", "old-b"),
    ]
    assert fleet.serving == {"new-0", "new-1"} and fleet.minimum_serving == 2
    assert result["retired"] == _instances("old-a", "old-b")
    assert describe_rollout_result(result, 3).startswith("Running 3 copies")
    assert describe_rollout_result(result, 1) is None
    assert resolve_rollout_policy({"maxUnavailable": 2.9}, 5).min_healthy == 3
    assert (
        resolve_rollout_policy({"maxUnavailable": 2, "minHealthy": 1}, 5).min_healthy
        == 1
    )


@pytest.mark.parametrize("failure", ["create", "ready", "capacity", "cancelled"])
async def test_grow_abort_keeps_old_instances_untouched(failure):
    fleet = GrowthFleet(["old-a", "old-b"])
    fleet.create_fails = failure == "create"
    fleet.ready = failure != "ready"
    polls = 0

    def cancelled():
        nonlocal polls
        polls += 1
        return failure == "cancelled" and polls == 2

    with pytest.raises(RolloutAbortedError) as caught:
        await run_grow_then_shrink(
            {
                "provider": fleet,
                "current": _instances("old-a", "old-b"),
                "policy": {
                    "replicas": 3,
                    "minHealthy": 3 if failure == "capacity" else 1,
                },
                "isCancelled": cancelled,
            }
        )
    error = caught.value
    assert error.role == failure and error.outcome["status"] == "aborted"
    assert not any(call[1].startswith("old-") for call in fleet.calls)
    assert fleet.serving == fleet.provisioned == {"old-a", "old-b"}
    if failure == "capacity":
        assert error.rolled_back == ["new-1", "new-0"]


async def test_grow_resume_and_retirement_failures():
    fleet = GrowthFleet(["existing"])
    fleet.listed = ["existing"]
    unchanged = await run_grow_then_shrink(
        {"provider": fleet, "policy": {"replicas": 1}}
    )
    assert unchanged["upstreams"] == [{"id": "existing"}] and not fleet.calls
    fleet.listed = ["existing", "extra", "spare"]
    fleet.fail_drain.add("existing")
    fleet.fail_destroy.add("existing")
    rolled = await run_grow_then_shrink(
        {
            "provider": fleet,
            "current": _instances("existing"),
            "policy": {"replicas": 2},
        }
    )
    assert fleet.serving == {"new-0"}
    assert rolled["status"] == "completed" and rolled["retired"] == []
    assert [failure["step"] for failure in rolled["failures"]] == ["drain", "destroy"]


async def test_in_place_soak_resets_after_probe_failure_and_uses_a_capacity_gate():
    elapsed = 0
    applied = []
    log = []

    async def sleep(milliseconds):
        nonlocal elapsed
        elapsed += milliseconds

    async def probe(identifier):
        if identifier == "first" and applied and elapsed == 50:
            raise OSError("fixture health check")
        return True

    async def apply(instance):
        applied.append((instance["id"], elapsed))

    async def restore(_):
        pytest.fail("A successful rollout must not invoke rollback")

    answer = await run_in_place(
        {
            "machines": _instances("first", "second"),
            "probeServing": probe,
            "apply": apply,
            "rollback": restore,
            "now": lambda: elapsed,
            "sleep": sleep,
            "betweenMs": 20,
            "policy": {"soakMs": 100, "soakProbeMs": 50, "soakGraceMs": 300},
            "log": log.append,
        }
    )
    assert answer["applied"] == ["first", "second"]
    assert applied == [("first", 0), ("second", 220)]
    assert any("Restarting" in text for text in log)


@pytest.mark.parametrize("policy", ["reverse", "none"])
async def test_in_place_failure_rolls_back_touched_instances_in_reverse(policy):
    restored = []

    async def probe(_):
        return True

    async def apply(machine):
        if machine["id"] == "second":
            raise RuntimeError("fixture failed after modification")

    async def restore(machine):
        restored.append(machine["id"])
        if machine["id"] == "second":
            raise ValueError("fixture rollback error")

    with pytest.raises(RolloutAbortedError) as caught:
        await run_in_place(
            {
                "machines": _instances("first", "second", "third"),
                "probeServing": probe,
                "apply": apply,
                "rollback": restore,
                "policy": {"rollback": policy},
            }
        )
    assert caught.value.role == "replace" and caught.value.failed == "second"
    if policy == "reverse":
        assert restored == ["second", "first"]
        assert caught.value.rolled_back == ["first"]
        assert caught.value.rollback_failures[0]["instance"]["id"] == "second"
    else:
        assert caught.value.rolled_back == restored == []
        assert caught.value.rollback_failures == []


async def test_in_place_capacity_refuses_without_a_serving_sibling():
    async def probe(identifier):
        return identifier == "only-healthy"

    async def unexpected(_):
        pytest.fail("Capacity failure must leave the old build untouched")

    with pytest.raises(RolloutAbortedError) as caught:
        await run_in_place(
            {
                "machines": _instances("only-healthy", "other"),
                "probeServing": probe,
                "apply": unexpected,
                "rollback": unexpected,
            }
        )
    assert caught.value.role == "capacity" and caught.value.rolled_back == []
