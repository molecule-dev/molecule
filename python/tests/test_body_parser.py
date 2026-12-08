"""Verify the body parser through actual FastAPI requests and configurable JSON middleware."""

import gzip
import os
from base64 import b64encode

import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from molecule_api.body_parser import BodyParser, JsonParserOptions
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import AsgiBodyParser
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import create_app


def _app(*, custom=False):
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    parser = BodyParser(bonds)
    assert not parser.has_provider()
    provider = AsgiBodyParser()
    if not custom:
        parser.set_provider(provider)
        assert parser.has_provider() and parser.get_provider() is provider
    app = create_app(bonds)
    if custom:
        assert parser.get_json_parser_factory() is None
        with pytest.raises(LookupError, match="No JSON parser factory"):
            parser.create_json_parser()
        parser.set_json_parser_factory(provider.create_json_parser)
        assert not parser.has_provider()
        assert parser.get_json_parser_factory() == provider.create_json_parser
        app.add_middleware(
            parser.create_json_parser(
                JsonParserOptions(
                    limit=24,
                    strict=False,
                    types=("application/vnd.example+json",),
                )
            )
        )

    @app.post("/inspect")
    async def inspect(request: Request):
        return {
            "parsed": request.state.body,
            "body": (await request.body()).decode("utf-8"),
            "raw": getattr(request.state, "raw_body", b"").decode("utf-8"),
        }

    return app


def test_body_parser_handles_json_forms_and_passes_through_other_content_types():
    with TestClient(_app()) as client:
        raw = '{ "example": [1, true] }'
        result = client.post(
            "/inspect", content=raw, headers={"Content-Type": "application/json"}
        )
        assert result.status_code == 200 and result.json() == {
            "parsed": {"example": [1, True]},
            "body": raw,
            "raw": raw,
        }
        compressed = client.post(
            "/inspect",
            content=gzip.compress(raw.encode()),
            headers={
                "Content-Type": "application/json",
                "Content-Encoding": "gzip",
            },
        )
        assert compressed.json() == result.json()
        form = "name=Example&object=%5B1%2C2%5D&enabled=false&name=Last"
        response = client.post(
            "/inspect",
            content=form,
            headers={
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
            },
        )
        assert response.json() == {
            "parsed": {"name": "Last", "object": [1, 2], "enabled": False},
            "body": form,
            "raw": "",
        }
        multipart = "--sample\r\nContent-Disposition: form-data; name=note\r\n\r\nHello\r\n--sample--\r\n"
        untouched = client.post(
            "/inspect",
            content=multipart,
            headers={"Content-Type": "multipart/form-data; boundary=sample"},
        )
        assert untouched.json() == {"parsed": {}, "body": multipart, "raw": ""}
        invalid = client.post(
            "/inspect", content="true", headers={"Content-Type": "application/json"}
        )
        assert (
            invalid.status_code == 400
            and invalid.json()["errorKey"] == "middleware.error.badRequest"
        )
        form = "&".join(f"field-{index}=value" for index in range(101))
        limit = client.post(
            "/inspect",
            content=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        assert (
            limit.status_code == 413
            and limit.json()["errorKey"] == "middleware.error.payloadTooLarge"
        )


def test_configured_json_factory_limits_only_its_declared_media_type():
    with TestClient(_app(custom=True)) as client:
        headers = {"Content-Type": "application/vnd.example+json"}
        assert (
            client.post("/inspect", content="123", headers=headers).json()["parsed"]
            == 123
        )
        capped = client.post(
            "/inspect",
            content='{"label":"a normal longer test input"}',
            headers=headers,
        )
        assert capped.status_code == 413
        passthrough = client.post(
            "/inspect",
            content="a plain text request",
            headers={"Content-Type": "text/plain"},
        )
        assert passthrough.json()["parsed"] == {}


@pytest.mark.parametrize("custom", [False, True])
async def test_body_parser_matches_pinned_express(custom, run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_EXPRESS_SERVER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express parser fixture is required")
    payload = b'{ "example": [1, true] }'
    multipart = b"--sample\r\nContent-Disposition: form-data; name=note\r\n\r\nHi\r\n--sample--\r\n"
    if custom:
        cases = [
            ({"Content-Type": "application/vnd.example+json"}, b"123"),
            (
                {"Content-Type": "application/vnd.example+json"},
                b'{"label":"this JSON body is too long"}',
            ),
            ({"Content-Type": "application/json"}, payload),
        ]
    else:
        cases = [
            ({"Content-Type": "application/json"}, payload),
            ({"Content-Type": "application/json"}, b"true"),
            ({"Content-Type": "application/json"}, b""),
            (
                {"Content-Type": "application/json", "Content-Encoding": "gzip"},
                gzip.compress(payload),
            ),
            (
                {"Content-Type": "application/x-www-form-urlencoded"},
                b"a=one&a=two&items=%5B1%2C2%5D",
            ),
            (
                {"Content-Type": "application/x-www-form-urlencoded"},
                b"&".join(f"field-{i}=value".encode() for i in range(101)),
            ),
            ({"Content-Type": "multipart/form-data; boundary=sample"}, multipart),
        ]

    original = await run_original_provider(
        "bonds/middleware/body-parser-express",
        """
        const {default: express} = await import('express');
        const {once} = await import('node:events');
        const app = express();
        if (data.custom) {
          app.use(provider.jsonParserFactory({type:'application/vnd.example+json', limit:24, strict:false}));
        } else {
          app.use(provider.provider);
        }
        app.post('/inspect', (request, response) => response.json({
          parsed: request.body ?? {}, raw: request.rawBody?.toString() ?? '',
        }));
        app.use((error, _request, response, _next) => {
          const status = error.status ?? 500;
          response.status(status).json({errorKey: status === 413
            ? 'middleware.error.payloadTooLarge' : 'middleware.error.badRequest'});
        });
        const server = app.listen(0, '127.0.0.1');
        if (!server.listening) await once(server, 'listening');
        try {
          const results = [];
          for (const [headers, content] of data.cases) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/inspect`, {
              method:'POST', headers, body:Buffer.from(content, 'base64'),
            });
            results.push([response.status, await response.json()]);
          }
          console.log(JSON.stringify(results));
        } finally {
          await new Promise((ok,fail) => server.close(error => error ? fail(error) : ok()));
        }
        """,
        {
            "custom": custom,
            "cases": [
                [headers, b64encode(content).decode()] for headers, content in cases
            ],
        },
        fixtures=(fixture,),
    )
    with TestClient(_app(custom=custom)) as client:
        for (headers, content), (status, expected) in zip(cases, original, strict=True):
            result = client.post("/inspect", content=content, headers=headers)
            assert result.status_code == status
            payload = result.json()
            if status >= 400:
                assert payload["errorKey"] == expected["errorKey"]
            else:
                assert payload["parsed"] == expected["parsed"]
                if not custom:
                    assert payload["raw"] == expected["raw"]
