"""Verify environment filtering, structured logs, and compatible transports."""

import asyncio
import json
import os
import subprocess
from io import StringIO
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.bonds.loglevel_logger import (
    LEVEL_MAP,
    LoglevelLogger,
    create_logger,
    get_level,
    log,
    loglevel,
    set_level,
)
from molecule_api.bonds.pino_logger import PinoLogger
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.winston_logger import WinstonLogger, WinstonTransport
from molecule_api.logger import Logger, Logs
from molecule_api.project import from_environment


def test_log_registry_environment_gate_console_and_provider_swap(monkeypatch, caplog):
    bonds = BondRegistry()
    logs = Logs(bonds)
    assert not logs.has_logger()
    monkeypatch.setenv("LOG_LEVEL", "DeBuG")
    assert logs.get_level() == "debug"
    monkeypatch.setenv("LOG_LEVEL", "silent")
    assert Logs(bonds).get_level() == "debug"
    first, second = StringIO(), StringIO()
    logs.set_logger(ConsoleLogger(stream=first))
    assert logs.has_logger()
    logs.trace("discarded")
    logs.debug("port", 4000, "available")  # noqa: PLE1205 - Molecule's logger accepts variadic arguments
    assert first.getvalue() == "port 4000 available\n"
    alternate = LoglevelLogger("alternate", stream=second)
    logs.set_logger(alternate)
    logs.debug("second")
    alternate.set_level("warn")
    assert alternate.get_level() == "warn"
    logs.info("rejected")
    logs.warn("saved")  # noqa: G010 - use the portable Molecule method name
    assert second.getvalue() == "second\nsaved\n"
    logs.set_level("silent")
    logs.error("muted")
    assert "muted" not in second.getvalue()
    logs.reset_logger()
    assert isinstance(bonds.get("logger"), Logger)
    logs.set_level("error")
    logs.error(  # noqa: PLE1205 - Molecule's logger accepts variadic arguments
        "fallback diagnostic", {"status": 503, "access_token": "sensitive-fixture"}
    )
    assert not logs.has_logger() and "fallback diagnostic" in caplog.text
    assert (
        '"status": 503' in caplog.text and '"access_token": "[redacted]"' in caplog.text
    )
    assert "sensitive-fixture" not in caplog.text


def test_logger_proxy_preserves_order_and_resolves_direct_bonds_at_call_time():
    class CapturingLogger(ConsoleLogger):
        def __init__(self):
            super().__init__()
            self.records = []

        def _output(self, level, args):
            self.records.append((level, args))

    bonds = BondRegistry()
    proxy = Logs(bonds)
    payload = {"name": "demo"}
    first, second = CapturingLogger(), CapturingLogger()
    bonds.bond("logger", first)
    proxy.set_level("trace")
    for level in ("trace", "debug", "info", "warn", "error"):
        getattr(proxy, level)(level, payload, 0)
    assert first.records == [
        (level, (level, payload, 0))
        for level in ("trace", "debug", "info", "warn", "error")
    ]
    assert all(record[1][1] is payload for record in first.records)
    assert not Logs(BondRegistry()).has_logger()
    bonds.bond("logger", second)
    proxy.info("new provider")
    assert second.records == [("info", ("new provider",))]
    proxy.reset_logger()
    assert not proxy.has_logger()
    assert bonds.get("logger") is not second


def test_loglevel_factory_has_named_thresholds_and_secret_safe_traces():
    assert log is loglevel and create_logger() is log
    set_level("warn")
    try:
        assert get_level() == "warn"
        first = create_logger("parity-named", level="info")
        second = create_logger("parity-named", level="error")
        assert first is second and first.get_level() == "error"
        assert get_level() == "warn"
    finally:
        set_level("trace")
    stream = StringIO()
    named = LoglevelLogger(stream=stream)
    named.trace("fixture log", {"token": "secret-fixture"})
    recorded = stream.getvalue()
    assert recorded.startswith('Trace: fixture log {"token": "[redacted]"}\n')
    assert (
        "    at test_loglevel_factory_has_named_thresholds_and_secret_safe_traces"
        in recorded
    )
    assert "secret-fixture" not in recorded


def test_loglevel_gates_match_pinned_native_library():
    path = os.getenv("MOLECULE_TEST_LOGLEVEL_JS_DIR")
    if path is None:
        pytest.skip("Set MOLECULE_TEST_LOGLEVEL_JS_DIR to loglevel 1.9.2")
    oracle = """
import { createRequire } from 'node:module';
const require = createRequire(process.argv[1]);
if (require('loglevel/package.json').version !== '1.9.2') throw new Error('Unexpected loglevel version');
const records = [];
const levels = ['trace','debug','info','warn','error','silent'];
for (const level of levels.slice(0, 5)) {
  console[level] = (...args) => records.push([level, args]);
}
console.log = (...args) => records.push(['debug', args]);
const loglevel = require('loglevel');
const named = loglevel.getLogger('parity-fixture');
for (const threshold of levels) {
  named.setLevel(threshold, false);
  for (const level of levels.slice(0, 5)) named[level](threshold, 7, false);
}
process.stdout.write(JSON.stringify({levels: Object.values(loglevel.levels), records}));
"""
    node = subprocess.run(
        ["node", "--input-type=module", "-e", oracle, str(Path(path) / "oracle.mjs")],
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    expected = json.loads(node.stdout)

    class Observer(LoglevelLogger):
        def __init__(self):
            super().__init__()
            self.records = []

        def _output(self, level, args):
            self.records.append([level, list(args)])

    observer = Observer()
    for threshold in LEVEL_MAP:
        observer.set_level(threshold)
        for level in ("trace", "debug", "info", "warn", "error"):
            getattr(observer, level)(threshold, 7, False)
    assert list(LEVEL_MAP.values()) == expected["levels"]
    assert observer.records == expected["records"]


def test_pino_records_child_bindings_and_private_fields():
    output = StringIO()
    key = uuid4().hex
    provider = PinoLogger(name="api", pretty=True, destination=output)
    child = provider.child({"service": "test", "authorization": key})
    child.error("Failed", {"nested": {"access_token": key}, "error": RuntimeError(key)})
    record = json.loads(output.getvalue())
    assert record["service"] == "test" and record["msg"] == "Failed"
    assert record["name"] == "api" and record["level"] == 50 and record["time"] > 0
    assert record["authorization"] == "[redacted]" and record["nested"] == {
        "access_token": "[redacted]"
    }
    assert record["error"] == {"type": "RuntimeError"} and key not in output.getvalue()


@pytest.mark.asyncio
async def test_winston_file_stream_and_http_filters(tmp_path, monkeypatch):
    events = []
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    async def accept(reader, writer):
        try:
            request = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            headers = dict(line.split(": ", 1) for line in request[1:] if line)
            payload = await reader.readexactly(int(headers["Content-Length"]))
            events.append(json.loads(payload))
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    stream = StringIO()
    path = tmp_path / "winston.jsonl"
    provider = WinstonLogger(
        level="info",
        transports=[
            WinstonTransport("stream", "debug", {"stream": stream}),
            WinstonTransport("file", options={"filename": path}),
            WinstonTransport(
                "http",
                "error",
                {"host": "127.0.0.1", "port": listener.sockets[0].getsockname()[1]},
            ),
        ],
    )
    async with listener:
        provider.debug("debug stream")
        provider.info("info file and stream")
        provider.error("error to all", {"password": uuid4().hex})
        await provider.close()
    assert [json.loads(line)["level"] for line in stream.getvalue().splitlines()] == [
        "debug",
        "info",
        "error",
    ]
    records = [json.loads(line) for line in path.read_text().splitlines()]
    assert [entry["level"] for entry in records] == ["info", "error"]
    assert events == [records[-1]] and events[0]["password"] == "[redacted]"
    provider.error("closed")
    assert len(events) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("broken_sink", [False, True])
async def test_bonded_logger_receives_sanitized_asgi_errors(broken_sink, caplog):
    class BrokenStream(StringIO):
        def write(self, text: str) -> int:
            raise OSError("Private sink detail")

    stream = StringIO()
    destination = BrokenStream() if broken_sink else stream
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={"logger": PinoLogger(destination=destination)},
    )

    @app.get("/failure")
    async def failure():
        raise RuntimeError("Private application error")

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        response = await client.get("/failure")
    assert response.status_code == 500
    if broken_sink:
        assert (
            "Unhandled API error (RuntimeError), bonded logger failed (OSError)"
            in caplog.text
        )
        assert "Private" not in caplog.text
    else:
        assert json.loads(stream.getvalue())["errorType"] == "RuntimeError"
        assert "Private application error" not in stream.getvalue()
