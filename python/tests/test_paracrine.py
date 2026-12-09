"""Registry, SQLite concurrency, legacy migration, and cross-runtime mailboxes."""

import asyncio
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.paracrine_cli import run_cli
from molecule_api.bonds.paracrine_file import FileParacrine
from molecule_api.paracrine import Paracrine, ParacrineProvider, is_paracrine_agent_id

_TIMESTAMP = 1_767_225_600_003


async def test_paracrine_core_scopes_provider_and_validates_flat_ids(tmp_path):
    valid = ["Task1", "agent:12", "user@example.test", "a" * 128, "reader.delivered"]
    invalid = [None, 1, "", "*", "a" * 129, "a\n", "agent/name", "white space"]
    assert all(is_paracrine_agent_id(value) for value in valid)
    assert not any(is_paracrine_agent_id(value) for value in invalid)
    mailbox = FileParacrine(tmp_path)
    try:
        primary, secondary = Paracrine(BondRegistry()), Paracrine(BondRegistry())
        assert primary.get_provider() is None
        with pytest.raises(LookupError, match="No paracrine store"):
            primary.require_provider()
        primary.set_provider(mailbox)
        assert isinstance(mailbox, ParacrineProvider)
        assert primary.has_provider() and primary.require_provider() is mailbox
        assert not secondary.has_provider()
    finally:
        await mailbox.aclose()


async def test_paracrine_lifecycle_and_claim_tokens_use_live_sqlite(tmp_path):
    now = _TIMESTAMP

    def clock():
        return now

    first = FileParacrine(tmp_path, clock_ms=clock)
    second = FileParacrine(tmp_path, clock_ms=clock)
    try:
        broadcast = await first.send(
            {"from": "control", "to": "*", "body": "announcement"}
        )
        direct = await first.send(
            {"from": "control", "to": "reader", "body": "first", "subject": "task:new"}
        )
        next_direct = await second.send(
            {"from": "peer", "to": "reader", "body": "second", "threadId": direct["id"]}
        )
        assert direct["sentAt"] == next_direct["sentAt"] == "2026-01-01T00:00:00.003Z"
        assert await first.receive({"for": "reader"}) == [
            broadcast,
            direct,
            next_direct,
        ]
        assert await second.receive({"for": "Reader"}) == [broadcast]
        assert await first.receive(
            {
                "for": "reader",
                "since": "2026-01-01T00:00:00.003Z",
                "subjectPrefix": "task:",
            }
        ) == [direct]
        assert (
            await first.receive({"for": "reader", "since": "2026-01-01T00:00:00.004Z"})
            == []
        )
        assert await first.pending("reader") == [
            item["id"] + ".json" for item in (broadcast, direct, next_direct)
        ]
        a, b = await asyncio.gather(
            first.claim_pending("reader", {"limit": 1}),
            second.claim_pending("reader", {"limit": 1}),
        )
        originals = {
            batch["claims"][0]["messageId"]: batch["claims"][0] for batch in (a, b)
        }
        assert set(originals) == {direct["id"], next_direct["id"]}
        assert min(batch["hidden"] for batch in (a, b)) > 0
        now += 31_000
        retried = (await first.claim_pending("reader", {"limit": 1}))["claims"]
        message_id = retried[0]["messageId"]
        assert message_id == direct["id"]
        await second.acknowledge_claims([originals[message_id]], "reader")
        await second.release_claims([originals[message_id]])
        assert await second.reads(message_id) == []
        await first.acknowledge_claims(retried, "worker")
        assert (await first.reads(message_id))[0]["by"] == "reader.delivered"
        assert direct in await first.receive({"for": "reader", "unreadOnly": True})
        await second.ack(message_id, "reader")
        original_receipt = await first.reads(message_id)
        now += 1_000
        await second.ack(message_id, "reader")
        assert await first.reads(message_id) == original_receipt
        assert direct not in await first.receive({"for": "reader", "unreadOnly": True})
        await second.release_claims([originals[next_direct["id"]]])
        assert next_direct["id"] + ".json" in await first.pending("reader")
        assert (await first.claim_pending("reader", {"limit": 0})) == {
            "claims": [],
            "hidden": 0,
        }
        assert (
            await second.purge({"before": direct["sentAt"], "includeReceipts": True})
            == 0
        )
        assert await second.purge({"before": "2026-01-01T00:00:00.004Z"}) == 3
        assert await first.reads(message_id) == original_receipt
        assert await second.receive({"for": "reader"}) == []
        with pytest.raises(ValueError, match="Invalid paracrine mailbox"):
            await first.pending("missing/path")
        with pytest.raises(ValueError, match="Invalid paracrine instant"):
            await first.receive({"for": "reader", "since": "unknown"})
        assert stat.S_IMODE(tmp_path.stat().st_mode) == 0o700
        assert stat.S_IMODE((tmp_path / "paracrine.sqlite").stat().st_mode) == 0o600
    finally:
        await first.aclose()
        await second.aclose()


async def test_paracrine_concurrent_open_and_same_instant_writes(tmp_path):
    writers = [FileParacrine(tmp_path, clock_ms=lambda: _TIMESTAMP) for _ in range(8)]
    try:
        messages = await asyncio.gather(
            *(
                store.send({"from": "sender", "to": "reader", "body": str(index)})
                for index, store in enumerate(writers)
            )
        )
        received = await writers[0].receive({"for": "reader"})
        assert received == sorted(messages, key=lambda message: message["id"])
        assert len({message["id"] for message in received}) == len(writers)
    finally:
        await asyncio.gather(*(store.aclose() for store in writers))


async def test_paracrine_legacy_import_quarantine_and_cli(tmp_path, monkeypatch):
    address = tmp_path / "messages" / "recipient"
    address.mkdir(parents=True)
    legacy = {
        "id": "legacy-id",
        "from": "author",
        "to": "recipient",
        "subject": "original",
        "body": "saved",
        "sentAt": "2025-12-31T18:00:00-06:00",
    }
    (address / "legacy-id.json").write_text(json.dumps(legacy))
    bad = address / "partial.json"
    bad.write_bytes(b"{")
    os.utime(bad, ns=(_TIMESTAMP * 1_000_000, _TIMESTAMP * 1_000_000))
    holder = tmp_path / "reads" / legacy["id"]
    holder.mkdir(parents=True)
    (holder / "recipient.delivered.json").write_text(
        '{"at":"2026-01-01T00:01:00.000Z"}'
    )
    (holder / "recipient.json").write_text("{}")
    fresh = FileParacrine(tmp_path, clock_ms=lambda: _TIMESTAMP)
    try:
        with pytest.raises(ValueError, match="incomplete"):
            await fresh.status()
        assert bad.exists()
    finally:
        await fresh.aclose()
    os.utime(bad, (1, 1))
    store = FileParacrine(tmp_path)
    try:
        assert await store.receive({"for": "recipient"}) == [legacy]
        assert await store.receive({"for": "recipient", "unreadOnly": True}) == []
        assert await store.pending("recipient") == []
        receipts = await store.reads(legacy["id"])
        assert [(item["by"], item["at"]) for item in receipts] == [
            ("recipient", legacy["sentAt"]),
            ("recipient.delivered", "2026-01-01T00:01:00.000Z"),
        ]
        status = await store.status()
        [quarantined] = status["unreadableLegacyFiles"]
        assert Path(quarantined).read_bytes() == b"{" and not bad.exists()
        assert await run_cli(
            ["recv", "--for", "recipient", "--unread"], root_dir=tmp_path
        ) == ["[]"]
        assert await run_cli(["status"], root_dir=tmp_path) == [
            json.dumps(status, separators=(",", ":"))
        ]
        monkeypatch.setenv("PARACRINE_DIR", str(tmp_path))
        command = [sys.executable, "-m", "molecule_api.bonds.paracrine_cli"]
        message = await asyncio.to_thread(
            subprocess.check_output,
            [*command, "send", "--from", "author", "--to", "recipient", "cli body"],
            text=True,
        )
        assert json.loads(message) in await store.receive({"for": "recipient"})
        before = (datetime.now(UTC) + timedelta(days=1)).isoformat()
        assert await store.purge({"before": before, "includeReceipts": True}) == 2
        assert await store.reads(legacy["id"]) == []
    finally:
        await store.aclose()


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_PARACRINE_JS_DIR"),
    reason="Published Node provider was not supplied",
)
async def test_paracrine_python_and_published_node_share_the_same_mailbox(tmp_path):
    location = Path(os.environ["MOLECULE_TEST_PARACRINE_JS_DIR"])
    oracle = (
        location / "node_modules/@molecule/api-paracrine-file/dist/index.js"
    ).resolve()
    node = shutil.which("node")
    assert oracle.is_file() and node
    # Import through the published file URL, with the temporary mailbox as an argv value.
    source = f"""
import {{ createProvider }} from {json.dumps(oracle.as_uri())};
const [root, id] = process.argv.slice(1);
const store = createProvider({{ rootDir: root }});
try {{
  const inbox = await store.receive({{ for: 'node', unreadOnly: true }});
  if (inbox.length !== 1 || inbox[0].id !== id) throw Error('Python message missing');
  await store.ack(id, 'node');
  const sent = await store.send({{ from: 'node', to: 'python', body: 'compiler checked', threadId: id }});
  console.log(JSON.stringify(sent));
}} finally {{ store.close(); }}
"""
    store = FileParacrine(tmp_path)
    try:
        original = await store.send(
            {"from": "python", "to": "node", "body": "hello from Python"}
        )
        command = [
            node,
            "--no-warnings",
            "--input-type=module",
            "-e",
            source,
            str(tmp_path),
            original["id"],
        ]
        sent = json.loads(
            await asyncio.to_thread(
                subprocess.check_output, command, text=True, timeout=15
            )
        )
        assert await store.receive({"for": "python"}) == [sent]
        assert (await store.reads(original["id"]))[0]["by"] == "node"
        assert await store.receive({"for": "node", "unreadOnly": True}) == []
        with sqlite3.connect(tmp_path / "paracrine.sqlite") as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == 1
    finally:
        await store.aclose()
