"""Exercise scheduler lifecycle, platform callbacks, and live advisory locks."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.cloudflare_scheduler import CloudflareScheduler
from molecule_api.bonds.default_scheduler import DefaultScheduler
from molecule_api.scheduler import ScheduledTask, Scheduler


async def test_default_scheduler_records_failure_and_skips_overlapping_ticks(caplog):
    registry = Scheduler(BondRegistry())
    assert registry.get_optional_provider() is None
    provider = DefaultScheduler(stagger_ms=0)
    registry.set_provider(provider)
    assert registry.get_optional_provider() is provider
    started = asyncio.Event()
    release = asyncio.Event()
    succeeded = asyncio.Event()
    calls = 0
    private = uuid4().hex

    async def work():
        nonlocal calls
        calls += 1
        if calls == 1:
            started.set()
            await release.wait()
            raise RuntimeError(private)
        registry.stop()
        succeeded.set()

    registry.schedule(ScheduledTask("work", 10, work))
    assert registry.get_status("work")["nextRunAt"] is None
    registry.start()
    try:
        await asyncio.wait_for(started.wait(), 1)
        await asyncio.sleep(0.04)
        assert registry.get_status("work")["isRunning"]
        assert calls == 1
        release.set()
        await asyncio.wait_for(succeeded.wait(), 1)
        state = registry.get_status("work")
        assert state["totalRuns"] == 2 and state["totalFailures"] == 1
        assert state["lastSuccessAt"] and state["lastRunAt"]
        assert state["durationMs"] >= 0 and state["lastError"] is None
        assert state["nextRunAt"] is None and not state["isRunning"]
        assert registry.unschedule("work")
        assert registry.get_all_statuses() == []
        if private in caplog.text:
            raise AssertionError("The scheduler logged a private handler error")
    finally:
        await provider.close()


async def test_default_scheduler_replaces_pending_timers_and_supports_one_off():
    provider = DefaultScheduler(stagger_ms=40)
    calls = []
    completed = asyncio.Event()

    async def one_off():
        calls.append("run")
        assert provider.unschedule("second")
        completed.set()

    async def obsolete():
        calls.append("obsolete")

    async def first():
        pass

    provider.schedule(ScheduledTask("first", 1000, first))
    provider.schedule(ScheduledTask("second", 5, obsolete))
    provider.schedule(ScheduledTask("disabled", 5, obsolete, enabled=False))
    provider.start()
    try:
        provider.schedule(ScheduledTask("second", 5, one_off))
        await asyncio.wait_for(completed.wait(), 1)
        await asyncio.sleep(0.07)
        assert calls == ["run"]
        assert [state["name"] for state in provider.get_all_statuses()] == [
            "first",
            "disabled",
        ]
        provider.stop()
        assert provider.get_status("first")["nextRunAt"] is None
        provider.start()
        assert provider.get_status("first")["nextRunAt"] is not None
    finally:
        await provider.close()


async def test_default_scheduler_matches_original_timer_lifecycle(caplog):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/scheduler/default/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("Node and the original default scheduler are required")
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", """
        import { registerHooks } from 'node:module';
        import { setTimeout as delay, setImmediate as idle } from 'node:timers/promises';
        const diagnostics = [];
        const marker = 'synthetic handler detail';
        globalThis.record = (message) => diagnostics.push(message);
        registerHooks({resolve(name, context, next) {
          if (name === '@molecule/api-bond') return {
            shortCircuit: true,
            url: 'data:text/javascript,export const getLogger=()=>({debug(){},warn(){},error(m){globalThis.record(m)}})',
          };
          return next(name, context);
        }});
        const {createProvider} = await import(process.argv[1]);
        const provider = createProvider({staggerMs: 0});
        let opened, release, done, previous, calls = 0;
        const first = new Promise(resolve => {opened = resolve});
        const held = new Promise(resolve => {release = resolve});
        const finished = new Promise(resolve => {done = resolve});
        provider.schedule({name: 'worker', intervalMs: 10, async handler() {
          if (++calls === 1) {
            opened();
            await held;
            throw new TypeError(marker);
          }
          previous = provider.getStatus('worker').lastError;
          provider.stop();
          done();
        }});
        provider.schedule({name: 'disabled', intervalMs: 10, enabled: false, async handler(){}});
        const holdLoop = setTimeout(() => {process.exitCode = 1}, 5000);
        provider.start();
        try {
          await first;
          await delay(45);
          const countWhileHeld = calls;
          const running = provider.getStatus('worker').isRunning;
          release();
          await finished;
          await idle();
          const state = provider.getStatus('worker');
          console.log(JSON.stringify({
            countWhileHeld, running, previousMatched: previous === marker, totalRuns: state.totalRuns,
            failures: state.totalFailures, error: state.lastError, next: state.nextRunAt,
            success: !!state.lastSuccessAt, disabled: provider.getStatus('disabled').totalRuns,
            privateLogs: diagnostics.every(message => !message.includes(marker)),
          }));
        } finally {
          provider.stop();
          clearTimeout(holdLoop);
        }
        """, source.as_uri(), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    output, _ = await asyncio.wait_for(process.communicate(), 8)
    assert process.returncode == 0
    original = json.loads(output)
    provider = DefaultScheduler(stagger_ms=0)
    started, release, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()
    calls, previous = 0, None
    marker = "synthetic handler detail"

    async def work():
        nonlocal calls, previous
        calls += 1
        if calls == 1:
            started.set()
            await release.wait()
            raise TypeError(marker)
        previous = provider.get_status("worker")["lastError"]
        provider.stop()
        finished.set()

    provider.schedule(ScheduledTask("worker", 10, work))
    provider.schedule(ScheduledTask("disabled", 10, work, enabled=False))
    provider.start()
    try:
        await asyncio.wait_for(started.wait(), 2)
        await asyncio.sleep(0.045)
        count_while_held = calls
        running = provider.get_status("worker")["isRunning"]
        release.set()
        await asyncio.wait_for(finished.wait(), 2)
        status = provider.get_status("worker")
        assert original == {
            "countWhileHeld": count_while_held, "running": running,
            "previousMatched": previous == marker, "totalRuns": status["totalRuns"],
            "failures": status["totalFailures"], "error": status["lastError"],
            "next": status["nextRunAt"], "success": bool(status["lastSuccessAt"]),
            "disabled": provider.get_status("disabled")["totalRuns"],
            "privateLogs": marker not in caplog.text,
        }
        assert count_while_held == 1 and running and previous == marker
    finally:
        release.set()
        await provider.close()


async def test_cloudflare_cron_dispatch_runs_tasks_sequentially_and_isolates_failures():
    provider = CloudflareScheduler(respect_interval_within_isolate=True)
    calls = []

    async def failing():
        calls.append("failing")
        raise ValueError("synthetic task failure")

    async def succeeds():
        calls.append("succeeded")

    provider.schedule(ScheduledTask("failing", 60_000, failing))
    provider.schedule(ScheduledTask("succeeds", 60_000, succeeds))
    provider.schedule(ScheduledTask("disabled", 60_000, succeeds, enabled=False))
    assert await provider.run_due_tasks() == []
    provider.start()
    state = await provider.run_due_tasks()
    assert await provider.run_due_tasks() == state
    assert [item["totalRuns"] for item in state] == [1, 1, 0]
    assert [item["lastError"] for item in state] == ["ValueError", None, None]
    assert all(item["nextRunAt"] is None for item in state)
    assert calls == ["failing", "succeeded"]
    provider.stop()
    assert await provider.run_due_tasks() == []


async def test_cloudflare_scheduler_matches_real_workerd_scheduled_events():
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_WORKER_SCHEDULER_JS_DIR")
    wrangler = os.getenv("MOLECULE_TEST_ARCHIVE_D1_WRANGLER")
    if not node or not fixture or not wrangler:
        pytest.skip("The pinned Workers runtime and TypeScript scheduler fixture are required")
    oracle = Path(wrangler).resolve().parents[1] / "package.json"
    private = uuid4().hex

    def normalized(status):
        stable_fields = (
            "name", "nextRunAt", "isRunning", "lastError", "totalRuns", "totalFailures", "enabled"
        )
        return {
            **{name: status[name] for name in stable_fields},
            "finished": status["lastRunAt"] is not None,
            "succeeded": status["lastSuccessAt"] is not None,
        }

    async def simulate(gated):
        provider = CloudflareScheduler(respect_interval_within_isolate=gated)
        calls, overlapping = [], []

        async def flaky():
            calls.append("first")
            overlapping.append((await provider.run_due_tasks())[0]["isRunning"])
            if calls == ["first"]:
                raise ValueError(private)

        async def after():
            calls.append("after")

        provider.schedule(ScheduledTask("first", 60_000, flaky))
        provider.schedule(ScheduledTask("after", 60_000, after))
        provider.schedule(ScheduledTask("off", 60_000, after, enabled=False))
        snapshots = [await provider.run_due_tasks()]
        provider.start()
        for _ in range(2):
            snapshots.append([normalized(status) for status in await provider.run_due_tasks()])
        provider.stop()
        snapshots.append(await provider.run_due_tasks())
        return {"calls": calls, "overlapping": overlapping, "snapshots": snapshots}

    source = """
import { createProvider } from './dist/provider.js';
function testScheduler(gated, privateMessage) {
  const scheduler = createProvider({respectIntervalWithinIsolate: gated});
  const observations = {calls: [], overlapping: [], snapshots: []};
  class ValueError extends Error {}
  scheduler.schedule({name:'first', intervalMs:60000, async handler() {
    observations.calls.push('first');
    observations.overlapping.push((await scheduler.runDueTasks())[0].isRunning);
    if (observations.calls.length === 1) throw new ValueError(privateMessage);
  }});
  const handler = async () => { observations.calls.push('after'); };
  scheduler.schedule({name:'after', intervalMs:60000, handler});
  scheduler.schedule({name:'off', intervalMs:60000, handler, enabled:false});
  return {scheduler, observations};
}
let cases;
export default {
  async scheduled(_event, env) {
    cases ??= [testScheduler(false, env.TEST_MARKER), testScheduler(true, env.TEST_MARKER)];
    for (const {scheduler, observations} of cases) {
      if (observations.snapshots.length === 1) scheduler.start();
      if (observations.snapshots.length === 3) scheduler.stop();
      observations.snapshots.push((await scheduler.runDueTasks()).map(state => {
        const { lastRunAt, lastSuccessAt, durationMs, ...status } = state;
        return {...status, finished:lastRunAt !== null, succeeded:lastSuccessAt !== null};
      }));
    }
  },
  async fetch() { return Response.json(cases.map(({observations}) => observations)); },
};
"""
    script = """
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const requireRuntime = createRequire(process.argv[1]);
const {Miniflare, convertV4MiniflareOptions} = requireRuntime('miniflare');
const bundle = await build({
  stdin: {contents:fixture.source, resolveDir:process.cwd()},
  bundle:true, format:'esm', platform:'neutral', external:['node:*'], write:false,
});
const options = { modules:true, script:bundle.outputFiles[0].text,
  compatibilityDate:'2025-01-01', compatibilityFlags:['nodejs_compat'],
  unsafeTriggerHandlers:true, bindings:{TEST_MARKER:fixture.marker} };
const worker = new Miniflare(convertV4MiniflareOptions?.(options) ?? options);
try {
  for (let time = 0; time < 4; time++) {
    const result = await worker.dispatchFetch('http://localhost/cdn-cgi/local/scheduled?format=json&time=' + (time * 1000));
    if (!result.ok || (await result.json()).outcome !== 'ok') {
      throw new Error(`Worker trigger returned HTTP ${result.status}`);
    }
  }
  const status = await worker.dispatchFetch('http://localhost/');
  process.stdout.write(JSON.stringify(await status.json()) + '\\n');
} finally { await worker.dispose(); }
"""
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, str(oracle),
        cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath), "WRANGLER_SEND_METRICS": "false"},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"source": source, "marker": private}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 25)
    assert process.returncode == 0, "The original scheduler's Workers cron fixture did not complete"
    leaked = private.encode() in output + diagnostics
    assert not leaked
    expected = [await simulate(False), await simulate(True)]
    assert json.loads(output.splitlines()[-1]) == expected


async def test_postgres_scheduler_fails_closed_and_reports_only_won_runs(monkeypatch):
    pytest.importorskip("asyncpg")
    from molecule_api.bonds.postgres_scheduler import (
        PostgresScheduler,
        PostgresTaskRunLock,
    )

    monkeypatch.delenv("DATABASE_URL", raising=False)
    unavailable = PostgresTaskRunLock()
    fallback = PostgresTaskRunLock(run_uncoordinated_on_lock_error=True)
    performed = asyncio.Event()

    async def run():
        performed.set()

    try:
        assert not await unavailable.run_exclusive("one", run)
        assert not performed.is_set()
        assert await fallback.run_exclusive("one", run)
        assert performed.is_set()
    finally:
        await unavailable.close()
        await fallback.close()

    class ContendedLock:
        attempts = 0

        async def run_exclusive(self, name, handler, *, hold_ms):
            assert name == "one" and hold_ms == 18
            self.attempts += 1
            if self.attempts == 1:
                return False
            await handler()
            return True

    lock = ContendedLock()
    scheduler = PostgresScheduler(lock=lock)
    performed.clear()

    async def run_once():
        scheduler.stop()
        performed.set()

    scheduler.schedule(ScheduledTask("one", 20, run_once))
    scheduler.start()
    try:
        await asyncio.wait_for(performed.wait(), 1)
        assert scheduler.get_status("one")["totalRuns"] == 1
        assert scheduler.get_status("one")["nextRunAt"] is None
        assert lock.attempts == 2
    finally:
        await scheduler.close()


def test_postgres_lock_hash_matches_original_typescript():
    pytest.importorskip("asyncpg")
    from molecule_api.bonds.postgres_scheduler import advisory_key_for_task

    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/scheduler/postgresql/src/lock.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the TypeScript scheduler lock are required for interoperability"
        )
    names = ["", "renew-subscriptions", "東京🦔", "cleanup / workspace"]
    script = """
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'pg') return {url: 'data:text/javascript,export default {}', shortCircuit: true};
  if (specifier === '@molecule/api-bond') return {url: 'data:text/javascript,export const getLogger = () => ({})', shortCircuit: true};
  return next(specifier, context);
}});
const { advisoryKeyForTask } = await import(process.argv[1]);
console.log(JSON.stringify(JSON.parse(process.argv[2]).map(advisoryKeyForTask)));
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri(), json.dumps(names)],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    assert [advisory_key_for_task(name) for name in names] == json.loads(result.stdout)


async def test_live_postgres_lock_coordinates_active_and_held_runs():
    asyncpg = pytest.importorskip("asyncpg")
    from molecule_api.bonds.postgres_scheduler import PostgresTaskRunLock

    dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not dsn:
        pytest.skip("Live PostgreSQL is required for scheduler lock coordination")

    entered = asyncio.Event()
    release = asyncio.Event()
    observed = []
    connections = []
    name = f"scheduler-parity-{uuid4().hex}"

    async def connect(value):
        connection = await asyncpg.connect(value)
        connections.append(connection)
        return connection

    async def slow():
        entered.set()
        await release.wait()
        observed.append("first")

    async def other():
        observed.append("second")

    first = PostgresTaskRunLock(dsn, connect=connect)
    second = PostgresTaskRunLock(dsn)

    async def acquire_after_release():
        async with asyncio.timeout(2):
            while not await second.run_exclusive(name, other):
                await asyncio.sleep(0.01)

    run = asyncio.create_task(first.run_exclusive(name, slow, hold_ms=300))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert not await first.run_exclusive(name, other)
        assert not await second.run_exclusive(name, other)
        assert await first.run_exclusive(f"{name}-distinct", other)
        release.set()
        assert await run
        assert not await second.run_exclusive(name, other)
        assert observed == ["second", "first"]
        await acquire_after_release()

        async def failure():
            raise ValueError("synthetic failure")

        with pytest.raises(ValueError, match="synthetic failure"):
            await first.run_exclusive(name, failure, hold_ms=300)
        assert await second.run_exclusive(name, other)

        entered.clear()
        release.clear()
        run = asyncio.create_task(first.run_exclusive(name, slow))
        await asyncio.wait_for(entered.wait(), 2)
        connections[0].terminate()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(run, 2)
        await acquire_after_release()
        assert await first.run_exclusive(name, other)
        assert len(connections) == 2
    finally:
        release.set()
        await asyncio.gather(run, return_exceptions=True)
        await first.close()
        await second.close()


async def test_live_postgres_scheduler_completes_active_handlers_when_stopped():
    pytest.importorskip("asyncpg")
    from molecule_api.bonds.postgres_scheduler import PostgresScheduler, PostgresTaskRunLock

    dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not dsn:
        pytest.skip("Live PostgreSQL is required for scheduler stop and restart")

    name = f"scheduler-stop-{uuid4().hex}"
    scheduler = PostgresScheduler(dsn, stagger_ms=0)
    contender = PostgresTaskRunLock(dsn)
    entered, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def handler():
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        if calls == 1:
            raise ValueError("synthetic scheduler failure")
        scheduler.stop()

    async def no_op():
        pass

    scheduler.schedule(ScheduledTask(name, 20_000, handler))
    scheduler.start()
    try:
        await asyncio.wait_for(entered.wait(), 4)
        scheduler.stop()
        assert scheduler.get_status(name)["nextRunAt"] is None
        assert not await contender.run_exclusive(name, no_op)
        release.set()
        async with asyncio.timeout(4):
            while not await contender.run_exclusive(name, no_op):
                await asyncio.sleep(0.01)
        failed = scheduler.get_status(name)
        assert failed["totalRuns"] == failed["totalFailures"] == 1
        assert failed["lastError"] == "synthetic scheduler failure"
        assert failed["nextRunAt"] is None
        entered.clear()
        scheduler.start()
        await asyncio.wait_for(entered.wait(), 4)
        async with asyncio.timeout(4):
            while scheduler.get_status(name)["totalRuns"] != 2:
                await asyncio.sleep(0.01)
        recovered = scheduler.get_status(name)
        assert recovered["lastError"] is None
        assert recovered["lastSuccessAt"] and recovered["nextRunAt"] is None
    finally:
        release.set()
        await scheduler.close()
        await contender.close()


async def test_live_postgres_scheduler_advisory_locks_interoperate_with_node():
    pytest.importorskip("asyncpg")
    from molecule_api.bonds.postgres_scheduler import PostgresTaskRunLock

    dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    fixture = os.getenv("MOLECULE_TEST_POSTGRES_SCHEDULER_JS_DIR")
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/scheduler/postgresql/src/lock.ts"
    )
    if not dsn or not node or not fixture or not source.is_file():
        pytest.skip("Live PostgreSQL and the pinned original Node driver are required")
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", """
        import { createRequire, registerHooks } from 'node:module';
        import { createInterface } from 'node:readline';
        import { pathToFileURL } from 'node:url';
        const driver = pathToFileURL(createRequire(process.argv[2]).resolve('pg')).href;
        registerHooks({ resolve(name, context, next) {
          if (name === 'pg') return {shortCircuit:true, url:driver};
          if (name === '@molecule/api-bond') return {
            shortCircuit: true,
            url: 'data:text/javascript,export const getLogger=()=>({warn(){},debug(){}})',
          };
          return next(name, context);
        } });
        const {createPostgresTaskRunLock} = await import(process.argv[1]);
        let lock, active, release;
        try {
          for await (const line of createInterface({input:process.stdin})) {
            const request = JSON.parse(line);
            let result = true;
            if (request.action === 'connect') {
              lock = createPostgresTaskRunLock({connectionString:request.dsn});
            } else if (request.action === 'hold') {
              let entered;
              const started = new Promise(resolve => {entered = resolve});
              const wait = new Promise(resolve => {release = resolve});
              active = lock.runExclusive(request.name, async () => {entered(true); await wait}, {holdMs:700});
              result = await Promise.race([started, active]);
            } else if (request.action === 'finish') {
              release();
              result = await active;
            } else {
              result = await lock.runExclusive(request.name, async () => {});
            }
            process.stdout.write(JSON.stringify(result) + '\\n');
          }
        } finally {
          release?.();
          await lock?.close();
        }
        """, source.as_uri(), str(Path(fixture).resolve() / "package.json"),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"PATH": os.environ.get("PATH", os.defpath)},
    )
    assert child.stdin is not None and child.stdout is not None

    async def command(action, name=None):
        payload = {"action": action, "name": name}
        if action == "connect":
            payload["dsn"] = dsn
        try:
            child.stdin.write(json.dumps(payload).encode() + b"\n")
            await child.stdin.drain()
            response = await asyncio.wait_for(child.stdout.readline(), 8)
        except (OSError, TimeoutError):
            pytest.fail("The private Node probe channel closed", pytrace=False)
        if response not in {b"true\n", b"false\n"}:
            pytest.fail("The live Node advisory-lock probe did not respond", pytrace=False)
        return response == b"true\n"

    name = f"shared-scheduler-東京-{uuid4().hex}"
    entered, release = asyncio.Event(), asyncio.Event()
    owner = PostgresTaskRunLock(dsn)
    observer = PostgresTaskRunLock(dsn)

    async def held():
        entered.set()
        await release.wait()

    async def no_op():
        pass

    active = asyncio.create_task(owner.run_exclusive(name, held, hold_ms=700))
    try:
        assert await command("connect")
        await asyncio.wait_for(entered.wait(), 5)
        assert not await command("try", name)
        assert await command("try", f"{name}-different")
        release.set()
        assert await active
        assert not await command("try", name)
        async with asyncio.timeout(4):
            while not await command("hold", name):
                await asyncio.sleep(0.035)
        assert not await command("try", name)
        assert not await observer.run_exclusive(name, no_op)
        assert await observer.run_exclusive(f"{name}-different", no_op)
        assert await command("finish")
        assert not await observer.run_exclusive(name, no_op)
        async with asyncio.timeout(4):
            while not await observer.run_exclusive(name, no_op):
                await asyncio.sleep(0.035)
    finally:
        release.set()
        await asyncio.gather(active, return_exceptions=True)
        await owner.close()
        await observer.close()
        child.stdin.close()
        try:
            await asyncio.wait_for(child.wait(), 3)
        except TimeoutError:
            child.kill()
            await child.wait()
    assert child.returncode == 0
