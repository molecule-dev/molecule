"""Drive the TypeScript and Python request telemetry middleware through HTTP responses."""

import json
import subprocess
from pathlib import Path

from fastapi.responses import Response, StreamingResponse
from fastapi.testclient import TestClient
from molecule_api.analytics_middleware import AnalyticsMiddlewareOptions
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.request_logging import RequestLogOptions
from molecule_api.server import create_app


def test_http_response_telemetry_matches_original_packages():
    root = Path(__file__).resolve().parents[2]
    run = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import { createServer } from 'node:http';
            import { registerHooks } from 'node:module';
            import { pathToFileURL } from 'node:url';
            import { once } from 'node:events';
            import { setImmediate } from 'node:timers/promises';
            const root = pathToFileURL(process.cwd() + '/');
            const packages = new Map([
              ['@molecule/api-bond', 'infrastructure/bond'],
              ['@molecule/api-logger', 'core/logger'],
            ]);
            registerHooks({
              resolve(specifier, context, next) {
                const pkg = packages.get(specifier);
                if (pkg) return next(new URL('packages/api/' + pkg + '/src/index.ts', root).href, context);
                if (specifier.startsWith('.') && specifier.endsWith('.js') &&
                    context.parentURL?.startsWith(root.href)) {
                  return next(specifier.slice(0, -3) + '.ts', context);
                }
                return next(specifier, context);
              },
            });
            const { bond } = await import('@molecule/api-bond');
            const { createRequestLoggingMiddleware } =
              await import('./packages/api/middleware/request-logging/src/middleware.ts');
            const { createAnalyticsMiddleware } =
              await import('./packages/api/middleware/analytics/src/middleware.ts');
            const paths = ['/health', '/quiet'];
            const logs = [];
            const events = [];
            const sink = {};
            for (const level of ['info', 'warn', 'error']) {
              sink[level] = (message, record) => logs.push({level, message, record});
            }
            bond('logger', sink);
            const logRequest = createRequestLoggingMiddleware({
              excludePaths: paths,
              baseFields: {service: 'api', marker: 'base'},
              resolveFields(req) {
                if (req.path === '/down') throw new Error('Field unavailable');
                return {marker: 'resolver'};
              },
            });
            const trackRequest = createAnalyticsMiddleware({excludePaths: paths});
            const server = createServer((req, res) => {
              req.path = new URL(req.url, 'http://127.0.0.1').pathname;
              logRequest(req, res, () => trackRequest(req, res, () => {
                res.statusCode = {'/ok': 201, '/warn': 409, '/down': 503}[req.path] ?? 200;
                res.write('one');
                setImmediate().then(() => res.end('two'));
              }));
            });
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            const base = 'http://127.0.0.1:' + server.address().port;
            try {
              const beforeProvider = await fetch(base + '/health/live');
              if (await beforeProvider.text() !== 'onetwo') throw new Error('Incomplete response');
              await setImmediate();
              bond('analytics', {track: async (event) => { events.push(event); }});
              const statuses = [];
              for (const path of ['/health', '/quiet', '/ok?sample=query', '/warn', '/down']) {
                const response = await fetch(base + path);
                statuses.push(response.status);
                if (await response.text() !== 'onetwo') throw new Error('Incomplete response');
              }
              await setImmediate();
              console.log(JSON.stringify({logs, events, statuses}));
            } finally {
              await new Promise((done, reject) =>
                server.close((error) => error ? reject(error) : done()));
            }
            """,
        ],
        cwd=root,
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    reference = json.loads(run.stdout)
    logs = []
    events = []

    class LogSink:
        def info(self, message, record):
            logs.append({"level": "info", "message": message, "record": record})

        def warn(self, message, record):
            logs.append({"level": "warn", "message": message, "record": record})

        def error(self, message, record):
            logs.append({"level": "error", "message": message, "record": record})

    class AnalyticsSink:
        async def identify(self, _user):
            pass

        async def page(self, _page):
            pass

        async def track(self, event):
            events.append(event)

    def resolve_fields(scope, _status):
        if scope["path"] == "/down":
            raise RuntimeError("Field unavailable")
        return {"marker": "resolver"}

    excluded = ("/health", "/quiet")
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("logger", LogSink())
    bonds.bond(
        "request-logging",
        RequestLogOptions(
            exclude_paths=excluded,
            base_fields={"service": "api", "marker": "base"},
            resolve_fields=resolve_fields,
        ),
    )
    bonds.bond("analytics-middleware", AnalyticsMiddlewareOptions(exclude_paths=excluded))
    app = create_app(bonds)

    @app.get("/quiet")
    def quiet():
        return Response()

    @app.get("/ok")
    def ok():
        return StreamingResponse(iter((b"one", b"two")), status_code=201)

    @app.get("/warn")
    def warn():
        return Response(status_code=409)

    @app.get("/down")
    def down():
        return Response(status_code=503)

    with TestClient(app) as client:
        assert client.get("/health/live").status_code == 200
        bonds.bond("analytics", AnalyticsSink())
        statuses = [
            client.get(path).status_code
            for path in ("/health", "/quiet", "/ok?sample=query", "/warn", "/down")
        ]
    assert statuses == reference["statuses"]
    assert len(logs) == len(reference["logs"]) == 4
    assert len(events) == len(reference["events"]) == 3
    for first, second, field in (
        (logs, reference["logs"], "record"),
        (events, reference["events"], "properties"),
    ):
        for got, expected in zip(first, second, strict=True):
            for entry in (got, expected):
                duration = entry[field].pop("duration_ms")
                assert isinstance(duration, int) and duration >= 0
            assert got == expected
