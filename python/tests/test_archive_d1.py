"""Wrangler command contracts and local D1 capture and restore."""

import asyncio
import json
import os
import shutil
import sys
from base64 import b64decode, b64encode
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.bonds.archive_d1_database import D1ExternalState


async def test_wrangler_file_export_default_remote_and_restore(tmp_path, monkeypatch):
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "d1-protocol-fixture")
    executable = tmp_path / "wrangler-fixture"
    executable.write_text(
        f"#!{sys.executable}\n"
        + """import os, sys
from pathlib import Path
args = sys.argv[1:]
assert args[:1] == ['d1'] and args[2] == 'fixture database'
assert '--remote' in args and args[args.index('--config') + 1] == 'example.toml'
assert os.getenv('CLOUDFLARE_API_TOKEN') == 'd1-protocol-fixture'
assert all('d1-protocol-fixture' not in arg for arg in args)
if args[1] == 'export':
    Path(args[args.index('--output') + 1]).write_bytes(b'CREATE TABLE fixture (id INTEGER);')
    print('A successful CLI prints progress on stdout')
else:
    assert args[1] == 'execute'
    assert Path(args[args.index('--file') + 1]).read_bytes() == b'CREATE TABLE fixture (id INTEGER);'
    assert not sys.stdin.read()
"""
    )
    executable.chmod(0o700)
    state = D1ExternalState(
        lambda _: ["fixture database"],
        wrangler_path=str(executable),
        wrangler_args=("--config", "example.toml"),
    )
    capture = await state.capture({"projectId": "fixture", "workDir": tmp_path})
    assert capture["records"] == [
        {
            "kind": "d1",
            "id": "fixture database",
            "part": "database/d1/fixture%20database.sql",
        }
    ]
    [part] = capture["parts"]
    assert part["content"] == b"CREATE TABLE fixture (id INTEGER);"
    staged = tmp_path / "restore.sql"
    staged.write_bytes(part["content"])
    await state.restore(
        {
            "projectId": "fixture",
            "records": capture["records"],
            "partPath": lambda _: staged,
        }
    )
    with pytest.raises(ValueError, match="unexpected or duplicate"):
        await state.restore(
            {
                "projectId": "fixture",
                "records": [{"kind": "d1", "id": "unknown", "part": part["path"]}],
                "partPath": lambda _: staged,
            }
        )


async def test_local_wrangler_d1_archive_round_trip(tmp_path, monkeypatch):
    tool = os.getenv("MOLECULE_TEST_ARCHIVE_D1_WRANGLER")
    if not tool:
        pytest.skip("Live local Wrangler tool is unavailable")
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    monkeypatch.setenv("WRANGLER_SEND_METRICS", "false")
    config = tmp_path / "wrangler.json"
    config.write_text(
        json.dumps(
            {
                "name": "molecule-d1-archive-fixture",
                "compatibility_date": "2026-09-01",
                "d1_databases": [
                    {
                        "binding": "DB",
                        "database_name": "parity-database",
                        "database_id": str(uuid4()),
                    }
                ],
            }
        )
    )
    flags = ("--config", str(config), "--cwd", str(tmp_path))

    async def sql(statement):
        process = await asyncio.create_subprocess_exec(
            tool,
            "d1",
            "execute",
            "parity-database",
            "--local",
            *flags,
            "--command",
            statement,
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        async with asyncio.timeout(45):
            output, _ = await process.communicate()
        assert process.returncode == 0, "The local Wrangler fixture query failed."
        return json.loads(output)

    await sql(
        "CREATE TABLE project (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO project VALUES (1, 'archive fixture');"
    )
    provider = D1ExternalState(
        lambda _: ["parity-database"],
        wrangler_path=tool,
        wrangler_args=flags,
        remote=False,
        timeout_seconds=45,
    )
    snapshot = await provider.capture({"projectId": "fixture", "workDir": tmp_path})
    [part] = snapshot["parts"]
    assert b"archive fixture" in part["content"]
    export = tmp_path / "recovery.sql"
    export.write_bytes(part["content"])
    await sql("DROP TABLE project;")
    await provider.restore(
        {
            "projectId": "fixture",
            "records": snapshot["records"],
            "partPath": lambda _: export,
        }
    )
    result = await sql("SELECT id, label FROM project;")
    assert result[0]["results"] == [{"id": 1, "label": "archive fixture"}]

    original = os.getenv("MOLECULE_TEST_ARCHIVE_D1_JS_DIR")
    node = shutil.which("node")
    if original and node:
        module = Path(original, "dist/provider.js").resolve()
        script = """
import { readFileSync } from 'node:fs';
const { createD1ExternalStateProvider } = await import(process.argv[1]);
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const provider = createD1ExternalStateProvider({ databaseNames: () => ['parity-database'],
  wranglerPath: fixture.tool, wranglerArgs: fixture.flags, remote: false });
await provider.restore({projectId: 'fixture', records: fixture.records, partPath: () => fixture.source});
const capture = await provider.capture({projectId: 'fixture', workDir: fixture.workDir});
process.stdout.write(JSON.stringify({records: capture.records, part: Buffer.from(capture.parts[0].content).toString('base64')}));
"""
        await sql("DROP TABLE project;")
        process = await asyncio.create_subprocess_exec(
            node, "--input-type=module", "--eval", script, module.as_uri(),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={"PATH": os.environ.get("PATH", os.defpath), "WRANGLER_SEND_METRICS": "false"},
        )
        payload = {"tool": tool, "flags": flags, "workDir": str(tmp_path),
                   "records": snapshot["records"], "source": str(export)}
        output, _ = await asyncio.wait_for(process.communicate(json.dumps(payload).encode()), 90)
        assert process.returncode == 0, "The native Wrangler TypeScript comparison failed"
        captured = json.loads(output)
        assert captured["records"] == snapshot["records"]
        assert captured["part"] == b64encode(part["content"]).decode()
        export.write_bytes(b64decode(captured["part"]))
        await sql("DROP TABLE project;")
        await provider.restore({
            "projectId": "fixture", "records": captured["records"], "partPath": lambda _: export,
        })
        result = await sql("SELECT id, label FROM project;")
        assert result[0]["results"] == [{"id": 1, "label": "archive fixture"}]
