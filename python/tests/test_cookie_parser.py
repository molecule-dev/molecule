"""Verify ASGI cookies against the original Express adapter."""

import base64
import hmac
import json
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.cookie_parser import CookieParser
from molecule_api.server import create_app

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "packages/api/bonds/middleware/cookie-parser-express/src/provider.ts"


def test_cookie_parsing_matches_express():
    current, old = uuid4().hex, uuid4().hex
    value = 'j:{"ready":true}'
    signature = (
        base64.b64encode(hmac.digest(old.encode(), value.encode(), "sha256"))
        .decode()
        .rstrip("=")
    )
    header = (
        f'options="s:{value}.{signature}"; options=duplicate; '
        "invalid=s:tampered; encoded=a%3Db; invalidEncoding=a%2G%3D; "
        "__proto__=data; bool=j:false; empty=j:[]; json=j:{}; ignored"
    )
    run = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            f"""
            import {{readFileSync}} from 'node:fs';
            import {{cookieParserFactory}} from './{SOURCE}';
            const {{keys, header}} = JSON.parse(readFileSync(0, 'utf8'));
            const req = {{headers: {{cookie: header}}}};
            cookieParserFactory(keys)(req, null, () => {{}});
            console.log(JSON.stringify([req.cookies, req.signedCookies]));
            """,
        ],
        cwd=ROOT,
        input=json.dumps({"keys": [current, old], "header": header}),
        capture_output=True,
        text=True,
        check=True,
    )
    expected = json.loads(run.stdout)
    parser = CookieParser([current, old])
    assert list(parser.parse(header)) == expected


def test_cookie_middleware_is_bonded_and_uses_a_custom_decoder():
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("cookie-parser", CookieParser(decode=str.upper))
    app = create_app(bonds)

    @app.get("/cookies")
    def cookies(request: Request):
        return [request.state.cookies, request.state.signed_cookies]

    with TestClient(app) as client:
        response = client.get(
            "/cookies", headers={"cookie": "name=molecule; name=ignored; id=a=b"}
        )
    assert response.json() == [{"name": "MOLECULE", "id": "A=B"}, {}]

    for invalid in ("", [], ["key", ""]):
        with pytest.raises(TypeError, match="nonempty"):
            CookieParser(invalid)
