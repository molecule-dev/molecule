"""Cron registry, local schedule behavior, and live BullMQ contracts."""

import asyncio
import json
import os
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.cron import Cron


@pytest.mark.asyncio
async def test_local_cron_initial_execution_timezone_bounds_and_management():
    pytest.importorskip("croniter")
    from molecule_api.bonds.local_cron import LocalCron

    cron = Cron(BondRegistry())
    assert not cron.has_provider()
    provider = LocalCron()
    cron.set_provider(provider)
    assert cron.has_provider() and cron.get_provider() is provider
    count = 0

    async def work():
        nonlocal count
        count += 1

    invalid = "invalid schedule"
    with pytest.raises(ValueError, match="Invalid cron expression for job"):
        await cron.schedule("calendar", invalid, work)
    now = datetime.now(UTC)
    try:
        id_ = await cron.schedule(
            "calendar",
            "0 3 * * *",
            work,
            {"timezone": "Europe/Tallinn", "runOnInit": True, "maxRuns": 2},
        )
        [job] = await cron.list()
        assert job.id == id_ and job.last_run >= now and job.run_count == 1
        assert job.next_run.astimezone(ZoneInfo("Europe/Tallinn")).hour == 3
        await cron.pause(id_)
        [paused] = await cron.list()
        assert paused.status == "paused" and paused.next_run is None
        await cron.resume(id_)
        assert (await cron.list())[0].next_run is not None
        await cron.run_now(id_)
        assert (await cron.list())[0].status == "completed" and count == 2
        with pytest.raises(RuntimeError, match="execution limit"):
            await cron.run_now(id_)
        await cron.cancel(id_)
        assert await cron.list() == []

        await cron.schedule(
            "future",
            "* * * * * *",
            work,
            {
                "startDate": now + timedelta(hours=1),
                "endDate": now.isoformat(),
                "runOnInit": True,
            },
        )
        [ended] = await cron.list()
        assert (
            ended.status == "completed"
            and ended.next_run is None
            and ended.run_count == 0
        )
    finally:
        await cron.close()


@pytest.mark.asyncio
async def test_local_cron_skips_overlapping_ticks_and_recovers_from_a_throw():
    pytest.importorskip("croniter")
    from molecule_api.bonds.local_cron import LocalCron

    cron = LocalCron()
    hits = []
    started = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()

    async def work():
        hits.append(datetime.now(UTC))
        if len(hits) == 1:
            started.set()
            await release.wait()
            raise RuntimeError("stub transient failure")
        finished.set()

    try:
        await cron.schedule(
            "fail then recover", "* * * * * *", work, {"noOverlap": True, "maxRuns": 2}
        )
        await asyncio.wait_for(started.wait(), timeout=2)
        await asyncio.sleep(1.05)
        assert len(hits) == 1
        release.set()
        await asyncio.wait_for(finished.wait(), timeout=2)
        [job] = await cron.list()
        assert job.run_count == 2 and job.status == "completed"
    finally:
        release.set()
        await cron.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("now", "next_run"),
    [
        (
            datetime(2026, 3, 28, 3, tzinfo=UTC),
            datetime(2026, 3, 30, 0, 30, tzinfo=UTC),
        ),
        (
            datetime(2026, 10, 25, 1, tzinfo=UTC),
            datetime(2026, 10, 25, 1, 30, tzinfo=UTC),
        ),
    ],
)
async def test_local_cron_keeps_wall_clock_time_across_timezone_changes(
    monkeypatch, now, next_run
):
    pytest.importorskip("croniter")
    from molecule_api.bonds import local_cron

    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

    monkeypatch.setattr(local_cron, "datetime", FrozenClock)
    provider = local_cron.LocalCron(timezone="Europe/Tallinn")

    async def work():
        pass

    try:
        await provider.schedule("Tallinn night time", "30 3 * * *", work)
        [job] = await provider.list()
        assert job.next_run == next_run
    finally:
        await provider.close()


async def test_local_cron_next_dates_match_original_provider(monkeypatch):
    from molecule_api.bonds import local_cron

    node = shutil.which("node")
    dependencies = os.getenv("MOLECULE_TEST_CRON_NODE_DIR")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/cron/node-cron/src/provider.ts"
    )
    if node is None or not dependencies or not source.is_file():
        pytest.skip("Node and the pinned node-cron provider are required")

    cases = [
        ["2026-02-26T01:00:01Z", "@DaIlY"],
        ["2026-02-26T01:00:01Z", "*/15 0-8/2 4 * * *"],
        ["2026-02-26T01:00:01Z", "0 12 L-2 * *"],
        ["2026-02-26T01:00:01Z", "0 12 1W * *"],
        ["2026-02-26T01:00:01Z", "0 12 LW * *"],
        ["2026-02-26T01:00:01Z", "0 12 L,3W * *"],
        ["2026-02-26T01:00:01Z", "0 12 * FEBRUARY FridayL"],
        ["2026-02-26T01:00:01Z", "0 12 ? * Sunday#1"],
        ["2026-02-26T01:00:01Z", "0 12 * * Fri-Mon"],
        ["2026-02-26T01:00:01Z", "0 12 13 * Fri"],
        ["2026-02-26T01:00:01Z", "0 12 0W * *"],
        ["2026-02-26T01:00:01Z", "0 12 * * 2#6"],
        ["2026-02-26T01:00:01Z", "0 12 L-31 * *"],
        ["2026-02-26T01:00:01Z", "0 12 * * 8-2"],
        ["2026-03-28T03:00:00Z", "30 3 * * *"],
        ["2026-10-25T00:10:00Z", "30 3 * * *"],
        ["2026-10-25T00:40:00Z", "30 3 * * *"],
        ["2026-10-25T01:00:00Z", "30 3 * * *"],
    ]
    child = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const [source, dependencies] = process.argv.slice(1);
        const parentURL = pathToFileURL(dependencies + '/package.json').href;
        registerHooks({ resolve(name, context, next) {
          if (name === 'node-cron') return next(name, { ...context, parentURL });
          if (name === '@molecule/api-logger') return next(
            'data:text/javascript,export const logger={error(){}}', context);
          return next(name, context);
        } });
        const { createProvider } = await import(source);
        const NativeDate = Date;
        const values = [];
        for (const [instant, pattern] of JSON.parse(readFileSync(0, 'utf8'))) {
          const frozen = NativeDate.parse(instant);
          globalThis.Date = class extends NativeDate {
            constructor(...args) { super(...(args.length ? args : [frozen])); }
            static now() { return frozen; }
          };
          const provider = createProvider({ timezone: 'Europe/Tallinn' });
          try {
            await provider.schedule('calendar', pattern, async () => {});
            const [job] = await provider.list();
            values.push(job.nextRun?.toISOString() ?? null);
          } catch (error) {
            if (!error.message.includes('Invalid cron expression for job')) throw error;
            values.push(null);
          } finally {
            await provider.close();
          }
        }
        process.stdout.write(JSON.stringify(values));
        """,
        source.as_uri(),
        dependencies,
        env={"TZ": "UTC"},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    output, _ = await asyncio.wait_for(child.communicate(json.dumps(cases).encode()), 15)
    assert child.returncode == 0
    original = json.loads(output)

    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

    monkeypatch.setattr(local_cron, "datetime", FrozenClock)

    async def work():
        pass

    for (instant, pattern), expected in zip(cases, original, strict=True):
        now = datetime.fromisoformat(instant)
        provider = local_cron.LocalCron(timezone="Europe/Tallinn")
        try:
            if expected is None:
                with pytest.raises(ValueError, match="Invalid cron expression for job"):
                    await provider.schedule("calendar", pattern, work)
            else:
                await provider.schedule("calendar", pattern, work)
                [job] = await provider.list()
                assert job.next_run == datetime.fromisoformat(expected), (instant, pattern)
        finally:
            await provider.close()


@pytest.mark.asyncio
async def test_bullmq_cron_fires_and_preserves_schedule_and_pause_across_workers():
    url = os.environ.get("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for BullMQ cron")
    from bullmq import Queue

    from molecule_api.bonds.bullmq_cron import BullMQCron

    queue_name = f"cron-parity-{uuid4().hex}"
    native = Queue(queue_name, {"connection": url})
    provider = BullMQCron(url, queue_name=queue_name)
    peer = BullMQCron(url, queue_name=queue_name)
    called = asyncio.Queue()

    async def handler():
        called.put_nowait(1)

    try:
        identifier = await provider.schedule(
            "periodic", "* * * * * *", handler, {"timezone": "Europe/Tallinn"}
        )
        assert identifier == "periodic"
        assert await native.getJobScheduler(identifier)
        assert await asyncio.wait_for(called.get(), timeout=4) == 1
        await provider.pause(identifier)
        assert await native.client.get(f"{queue_name}:cron-paused:{identifier}") == "1"
        assert (await provider.list())[0].status == "paused"
        await provider.close()

        # A second worker registers the existing schedule and honors the shared pause flag.
        await peer.schedule(identifier, "* * * * * *", handler)
        assert (await peer.list())[0].status == "paused"
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(called.get(), timeout=1.2)
        await peer.resume(identifier)
        assert await asyncio.wait_for(called.get(), timeout=4) == 1
        await peer.run_now(identifier)
        assert (await peer.list())[0].run_count >= 2
        await peer.close()

        # Cancel a persisted job from a provider with an empty callback registry.
        cleanup = BullMQCron(url, queue_name=queue_name)
        try:
            await cleanup.cancel(identifier)
            assert not await native.isJobScheduler(identifier)
        finally:
            await cleanup.close()
    finally:
        await provider.close()
        await peer.close()
        await native.obliterate(force=True)
        await native.close()
