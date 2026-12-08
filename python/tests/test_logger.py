"""Verify environment filtering, structured logs, and compatible transports."""

import asyncio
import gzip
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
from molecule_api.bonds.pino_logger import PinoLogger, PinoTransport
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
    logs.debug(
        "port", 4000, "available"
    )  # noqa: PLE1205 - Molecule's logger accepts variadic arguments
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


async def test_pino_variadic_records_match_original_provider(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_LOGGER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Pino provider fixture is required")
    original = await run_original_provider(
        "bonds/logger/pino",
        """
        process.env.NODE_ENV = 'production';
        const lines = [];
        const logger = provider.createLogger({level:'info', name:'api', pretty:true,
          destination:{write(line){ lines.push(JSON.parse(line)); }}});
        logger.debug('filtered');
        logger.info('Server started on port', 3000);
        logger.warn('tries=%d ready=%s', 2, true);
        logger.error('Connection rejected', {stage:'boot', context:{retriable:true}});
        logger.info({component:'worker'}, 'cycle %d', 4);
        logger.info(12);
        logger.info(true);
        logger.info();
        console.log(JSON.stringify(lines));
        """,
        {},
        fixtures=(fixture,),
    )
    child = await run_original_provider(
        "bonds/logger/pino",
        """
        process.env.NODE_ENV = 'production';
        provider.createChildLogger({component:'api'}).info('Ready',{phase:'listen'});
        """,
        {},
        fixtures=(fixture,),
    )
    original.append(child)
    output = StringIO()
    logger = PinoLogger(level="info", name="api", pretty=True, destination=output)
    logger.debug("filtered")
    logger.info("Server started on port", 3000)
    logger.warn("tries=%d ready=%s", 2, True)
    logger.error(
        "Connection rejected", {"stage": "boot", "context": {"retriable": True}}
    )
    logger.info({"component": "worker"}, "cycle %d", 4)
    logger.info(12)
    logger.info(True)
    logger.info()
    PinoLogger(destination=output).child({"component": "api"}).info(
        "Ready", {"phase": "listen"}
    )
    native = [json.loads(line) for line in output.getvalue().splitlines()]
    for record in [*original, *native]:
        assert record.pop("time") > 0
        assert record.pop("pid") > 0
        assert record.pop("hostname")
    assert native == original


async def test_pino_pretty_records_match_original_formatter(
    run_original_provider, monkeypatch, capsys
):
    fixture = os.getenv("MOLECULE_TEST_LOGGER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Pino pretty fixture is required")
    instant = 1700000000000
    original = await run_original_provider(
        "bonds/logger/pino",
        """
        const {default:pretty} = await import('pino-pretty');
        const format = pretty.prettyFactory({colorize:true,translateTime:'HH:MM:ss',ignore:'pid,hostname'});
        const logger = provider.createLogger({name:'api', destination: {write(line) {
          const row = JSON.parse(line);
          row.time = data.instant;
          message += format(JSON.stringify(row));
        }}});
        let message = '';
        logger.info('Ready');
        logger.warn('Retrying', {context:{ok:true},flag:true});
        logger.trace(false);
        console.log(JSON.stringify(message));
        """,
        {"instant": instant},
        fixtures=(fixture,),
    )
    monkeypatch.setattr(
        "molecule_api.bonds.pino_logger.time_ns", lambda: instant * 1_000_000
    )
    logger = PinoLogger(name="api", pretty=True)
    logger.info("Ready")
    logger.warn("Retrying", {"context": {"ok": True}, "flag": True})
    logger.trace(False)
    assert capsys.readouterr().out == original

    ordinary, warnings = StringIO(), StringIO()
    logger = PinoLogger(
        transports=[PinoTransport(ordinary), PinoTransport(warnings, "warn")]
    )
    logger.info("One")
    logger.warn("Two")
    assert [json.loads(line)["msg"] for line in ordinary.getvalue().splitlines()] == [
        "One",
        "Two",
    ]
    assert json.loads(warnings.getvalue())["msg"] == "Two"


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


async def test_winston_variadic_records_match_original_provider(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_LOGGER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Winston provider fixture is required")
    original = await run_original_provider(
        "bonds/logger/winston",
        """
        const {Writable} = await import('node:stream');
        const records = [];
        const stream = new Writable({write(chunk, _encoding, callback) {
          records.push(JSON.parse(chunk.toString())); callback();
        }});
        const logger = provider.createLogger({level:'info', format:'json',
          transports:[{type:'stream',level:'debug',options:{stream}}]});
        const consoleLines = [];
        const consoleStream = new Writable({write(chunk, _encoding, callback) {
          consoleLines.push(chunk.toString().slice(9)); callback();
        }});
        const colored = provider.createLogger({format:'console',
          transports:[{type:'stream',options:{stream:consoleStream}}]});
        logger.trace('filtered');
        logger.debug('debug', {component:'database'});
        logger.info('attempt=%d ok=%s', 4, true);
        logger.warn('Elapsed', 17, 'ms');
        logger.info(12);
        logger.info();
        colored.trace('tracing');
        colored.info('Ready',{task:'sample'});
        await new Promise(resolve=>setImmediate(resolve));
        console.log(JSON.stringify({records,consoleLines}));
        """,
        {},
        fixtures=(fixture,),
    )
    sink = StringIO()
    logger = WinstonLogger(
        level="info", transports=[WinstonTransport("stream", "debug", {"stream": sink})]
    )
    logger.trace("filtered")
    logger.debug("debug", {"component": "database"})
    logger.info("attempt=%d ok=%s", 4, True)
    logger.warn("Elapsed", 17, "ms")
    logger.info(12)
    logger.info()
    await logger.close()
    native = [json.loads(line) for line in sink.getvalue().splitlines()]
    for record in [*original["records"], *native]:
        assert record.pop("timestamp").endswith("Z")
    assert native == original["records"]
    console = StringIO()
    colored = WinstonLogger(format="console", transports=[WinstonTransport("stream", options={"stream": console})])
    colored.trace("tracing")
    colored.info("Ready", {"task": "sample"})
    await colored.close()
    assert [line[9:] for line in console.getvalue().splitlines(keepends=True)] == original["consoleLines"]


async def test_winston_http_batches_match_original_provider(
    run_original_provider, monkeypatch
):
    fixture = os.getenv("MOLECULE_TEST_LOGGER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Winston HTTP transport fixture is required")
    secret = uuid4().hex
    reports = []
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    async def receive(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            headers = {
                name.lower(): value.strip()
                for name, value in (line.split(":", 1) for line in head[1:] if line)
            }
            report = json.loads(
                await reader.readexactly(int(headers["content-length"]))
            )
            for row in report:
                assert row.pop("timestamp").endswith("Z")
            reports.append(
                (head[0], headers.get("authorization") == f"Bearer {secret}", report)
            )
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    async with server:
        await run_original_provider(
            "bonds/logger/winston",
            """
            const logger = provider.createLogger({format:'json',transports:[{type:'http', options:{
              host:'127.0.0.1',port:data.port,path:'/logs',auth:{bearer:data.credential},
              batch:true,batchCount:2,batchInterval:30,
            }}]});
            logger.info('first'); logger.warn('second', {area:'queue'}); logger.error('third');
            await new Promise(resolve => setTimeout(resolve, 180));
            console.log(JSON.stringify({done:true}));
            """,
            {"port": port, "credential": secret},
            fixtures=(fixture,),
        )
        expected = reports.copy()
        assert len(expected) == 2
        reports.clear()
        logger = WinstonLogger(
            transports=[
                WinstonTransport(
                    "http",
                    options={
                        "host": "127.0.0.1",
                        "port": port,
                        "path": "/logs",
                        "auth": {"bearer": secret},
                        "batch": True,
                        "batchCount": 2,
                        "batchInterval": 30,
                    },
                )
            ]
        )
        logger.info("first")
        logger.warn("second", {"area": "queue"})
        logger.error("third")
        await logger.close()
    assert reports == expected
    assert all(verified for _, verified, _ in reports)


@pytest.mark.parametrize("tailable", [True, False])
async def test_winston_file_rotation_preserves_the_original_records(
    tmp_path, tailable, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_LOGGER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Winston file transport fixture is required")
    messages = [f"{index}: " + "x" * 90 for index in range(7)]
    node_files, native_files = tmp_path / "reference", tmp_path / "native"
    common = {
        "maxsize": 200,
        "maxFiles": 3,
        "tailable": tailable,
        "zippedArchive": True,
    }
    await run_original_provider(
        "bonds/logger/winston",
        """
        const logger = provider.createLogger({format:'json',transports:[{type:'file',
          options:{...data.options,dirname:data.directory,filename:'app.log'}}]});
        await new Promise(resolve => setTimeout(resolve, 30));
        for (const message of data.messages) {
          logger.info(message);
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        console.log(JSON.stringify({done:true}));
        """,
        {"options": common, "directory": str(node_files), "messages": messages},
        fixtures=(fixture,),
    )
    logger = WinstonLogger(
        transports=[
            WinstonTransport(
                "file",
                options={
                    **common,
                    "dirname": native_files,
                    "filename": "app.log",
                },
            )
        ]
    )
    for message in messages:
        logger.info(message)
    await logger.close()

    def records(directory):
        result = {}
        for path in sorted(directory.iterdir()):
            payload = path.read_bytes()
            if path.suffix == ".gz":
                payload = gzip.decompress(payload)
            if payload:
                result[path.name] = [
                    json.loads(row)["message"] for row in payload.splitlines()
                ]
        return result

    assert records(native_files) == records(node_files)
    assert any(path.suffix == ".gz" for path in native_files.iterdir())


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
