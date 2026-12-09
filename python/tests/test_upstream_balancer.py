"""Verify Python and TypeScript upstream selection around health changes."""

import json
import shutil
import subprocess
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.default_upstream_balancer import (
    DefaultUpstreamBalancer,
    upstream_key,
)
from molecule_api.upstream_balancer import UpstreamBalancer


def test_balancer_registry_and_concurrent_per_host_rotation():
    balancer = UpstreamBalancer(BondRegistry())
    assert not balancer.has_provider()
    with pytest.raises(LookupError):
        balancer.get_provider()
    balancer.set_provider(DefaultUpstreamBalancer())
    members = [
        {"host": "loopback.example.test", "port": port} for port in (3000, 3001, 3002)
    ]
    with ThreadPoolExecutor(max_workers=4) as executor:
        ports = executor.map(
            lambda _: balancer.pick_upstream("app.example.test", members)["port"],
            range(120),
        )
        assert Counter(ports) == {3000: 40, 3001: 40, 3002: 40}
    assert balancer.pick_upstream("another.example.test", members) is members[0]
    assert (
        balancer.pick_retry_upstream("another.example.test", members[0], members[:1])
        is members[0]
    )
    with pytest.raises(ValueError, match="upstream set is empty"):
        balancer.pick_upstream("app.example.test", [])


def test_default_upstream_balancer_matches_original_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/upstream-balancer/default/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the original TypeScript balancer are required for interoperability"
        )
    members = [
        {"host": "loopback.example.test", "port": 3000, "label": "first"},
        {"host": "loopback.example.test", "port": 3001, "label": "second"},
        {"host": "loopback.example.test", "port": 3002, "label": "third"},
    ]
    operations = [
        ["pick", "one", [0, 1, 2]],
        ["pick", "one", [0, 1, 2]],
        ["pick", "two", [0, 1, 2]],
        ["fail", 1],
        ["drain", 2],
        ["pick", "one", [0, 1, 2]],
        ["retry", "one", 0, [0, 1, 2]],
        ["time", 300],
        ["suspect", 1],
        ["retry", "one", 0, [0, 1, 2]],
        ["fail", 0],
        ["fail", 1],
        ["pick", "one", [0, 1, 2]],
        ["success", 1],
        ["clear", 2],
        ["draining", 2],
        ["retry", "one", 1, [0, 1, 2]],
        ["retry", "one", 1, [1]],
        ["reset"],
        ["pick", "one", [0, 1, 2]],
    ]
    script = """
import { readFileSync } from 'node:fs';
const { createProvider, upstreamKey } = await import(process.argv[1]);
const { members, operations } = JSON.parse(readFileSync(0, 'utf8'));
let now = 0;
const provider = createProvider({ now: () => now, failureCooldownMs: 300 });
const results = [];
for (const [op, a, b, c] of operations) {
  if (op === 'pick') results.push(provider.pick(a, b.map(i => members[i])).label);
  if (op === 'retry') results.push(provider.pickRetry(a, members[b], c.map(i => members[i])).label);
  if (op === 'fail') provider.noteFailure(members[a]);
  if (op === 'success') provider.noteSuccess(members[a]);
  if (op === 'suspect') results.push(provider.isSuspect(members[a]));
  if (op === 'drain') provider.markDraining(upstreamKey(members[a]));
  if (op === 'clear') provider.clearDraining(upstreamKey(members[a]));
  if (op === 'draining') results.push(provider.isDraining(members[a]));
  if (op === 'reset') provider.reset();
  if (op === 'time') now = a;
}
console.log(JSON.stringify(results));
"""
    node_result = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri()],
        input=json.dumps({"members": members, "operations": operations}),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    now = 0
    provider = DefaultUpstreamBalancer(failure_cooldown_ms=300, now=lambda: now)
    results = []
    for op, *args in operations:
        match op:
            case "pick":
                host, candidates = args
                results.append(
                    provider.pick(host, [members[i] for i in candidates])["label"]
                )
            case "retry":
                host, avoided, candidates = args
                results.append(
                    provider.pick_retry(
                        host, members[avoided], [members[i] for i in candidates]
                    )["label"]
                )
            case "fail":
                provider.note_failure(members[args[0]])
            case "success":
                provider.note_success(members[args[0]])
            case "suspect":
                results.append(provider.is_suspect(members[args[0]]))
            case "drain":
                provider.mark_draining(upstream_key(members[args[0]]))
            case "clear":
                provider.clear_draining(upstream_key(members[args[0]]))
            case "draining":
                results.append(provider.is_draining(members[args[0]]))
            case "time":
                now = args[0]
            case "reset":
                provider.reset()
    assert results == json.loads(node_result.stdout)
