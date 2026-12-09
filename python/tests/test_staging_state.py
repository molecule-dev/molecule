"""Stage state is portable JSON and concurrent Python writers preserve each entry."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.staging import Staging, branch_to_slug
from molecule_api.staging_state import (
    add_environment,
    allocate_port,
    get_environment,
    list_environments,
    load_state,
    remove_environment,
    save_state,
    state_path,
)


def test_staging_slug_and_unbonded_access():
    assert branch_to_slug("refs/heads/ fix/Å-CAPS_and.x--") == "fix-caps-and-x"
    assert branch_to_slug("abc/def", 4) == "abc"
    assert branch_to_slug("é!") == ""
    registry = BondRegistry()
    stage = Staging(registry)
    assert stage.get_provider() is None and not stage.has_provider()

    async def noop(*args, **kwargs):
        pass

    provider = SimpleNamespace(
        name="fixture",
        check_prerequisites=noop,
        up=noop,
        down=noop,
        health=noop,
        logs=noop,
        list=noop,
    )
    stage.set_provider(provider)
    assert stage.get_provider() is provider and stage.has_provider()
    assert not Staging(BondRegistry()).has_provider()


def record(slug, ports=None):
    return {
        "slug": slug,
        "branch": f"feature/{slug}",
        "driver": "docker-compose",
        "status": "running",
        "createdAt": "2026-01-03T12:00:00Z",
        "updatedAt": "2026-01-03T12:00:00Z",
        "urls": {},
        "ports": ports or {},
        "driverMeta": {"probe": "stage"},
    }


async def test_staging_state_round_trip_allocation_and_concurrent_writes(tmp_path):
    assert state_path(tmp_path) == tmp_path / ".molecule" / "staging.json"
    assert await load_state(tmp_path) == {"version": 1, "environments": {}}
    await save_state(
        tmp_path,
        {
            "version": 1,
            "environments": {"prior": record("prior", {"api": 4001, "db": 4003})},
        },
    )
    await asyncio.gather(
        *(add_environment(tmp_path, record(f"new-{i}")) for i in range(25))
    )
    assert len(await list_environments(tmp_path)) == 26
    assert await allocate_port(tmp_path, {"start": 4000, "end": 4007}) == {
        "api": 4000,
        "app": 4002,
        "db": 4004,
    }
    with pytest.raises(ValueError, match="No free ports available in range 4000-4003"):
        await allocate_port(tmp_path, {"start": 4000, "end": 4003})
    await add_environment(tmp_path, record("prior", {"api": 4010}))
    assert await get_environment(tmp_path, "prior") == record("prior", {"api": 4010})
    await remove_environment(tmp_path, "prior")
    assert await get_environment(tmp_path, "prior") is None
    path = state_path(tmp_path)
    assert json.loads(path.read_text())["version"] == 1
    path.write_text("{broken")
    assert await list_environments(tmp_path) == []


async def test_interoperates_with_published_typescript_staging_state(tmp_path):
    directory = os.getenv("MOLECULE_TEST_STAGING_JS_DIR")
    if not directory or not shutil.which("node"):
        pytest.skip("Published staging state utility is opt-in")
    await add_environment(tmp_path, record("from-python", {"api": 4110}))
    script = """
import {pathToFileURL} from 'node:url';
const [entry, root] = process.argv.slice(1);
const {getEnvironment, addEnvironment, allocatePort} = await import(pathToFileURL(entry));
const original = await getEnvironment(root, 'from-python');
const ports = await allocatePort(root, {start:4110, end:4119});
await addEnvironment(root, {...original, slug:'from-node', ports});
"""
    entry = Path(directory) / "node_modules/@molecule/api-staging-state/dist/index.js"
    await asyncio.to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script, str(entry), str(tmp_path)],
        check=True,
        capture_output=True,
        timeout=20,
    )
    found = await get_environment(tmp_path, "from-node")
    assert found and found["ports"] == {"api": 4111, "app": 4112, "db": 4113}
