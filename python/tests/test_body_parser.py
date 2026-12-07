"""Verify the body parser through actual FastAPI requests and configurable JSON middleware."""

import gzip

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
