"""Mock fixture routing and state behavior over real loopback HTTP."""

import asyncio
import json
import sys
from pathlib import Path

import pytest
from httpx import AsyncClient
from molecule_api.mock_server import (
    ResponseState,
    build_mock_fixture_set,
    compile_route_path,
    create_mock_server,
    parse_state,
)


def test_mock_paths_compile_and_invalid_fixture_names_the_source(tmp_path: Path):
    pattern, names = compile_route_path("/api/files{/*path}")
    assert names == ("path",)
    assert pattern.fullmatch("/API/FILES")
    assert pattern.fullmatch("/api/files/team/avatar.png/")
    assert not pattern.fullmatch("/api/files-other")
    assert parse_state("  ERROR ") == ResponseState("error", status_code=500)
    assert parse_state("typo") == ResponseState()
    with pytest.raises(ValueError, match="No fixture data"):
        build_mock_fixture_set("demo", tmp_path)
    (tmp_path / "bad.json").write_text("{]", encoding="utf-8")
    with pytest.raises(ValueError, match=r"Invalid JSON in fixture file .*bad\.json"):
        build_mock_fixture_set("demo", tmp_path)


async def test_mock_fixture_server_state_precedence_and_wire_shapes(tmp_path: Path):
    user = {"id": "person", "name": "Visible user"}
    files = {
        "users": [user],
        "reports": {"summary": {"total": 1}, "users/me": {"id": "current"}},
        "admin": {"people": [user]},
        "cart": [{"quantity": 2, "product": {"price": 1000}}],
    }
    for name, value in files.items():
        (tmp_path / f"{name}.json").write_text(json.dumps(value), encoding="utf-8")
    fixture_set = build_mock_fixture_set("demo", tmp_path)
    server = await create_mock_server(
        "demo", custom_fixtures=fixture_set, port=0, logging=False
    )
    try:
        assert server.host == "127.0.0.1" and server.port > 0
        assert server.get_fixtures() == fixture_set
        async with AsyncClient(base_url=f"http://127.0.0.1:{server.port}") as client:
            health = (await client.get("/health")).json()
            assert health == {
                "status": "ok",
                "appType": "demo",
                "endpoints": len(fixture_set["endpoints"]),
            }
            assert (await client.get("/api/users")).json() == [user]
            assert (await client.get("/api/users/me")).json() == {"id": "current"}
            assert (await client.get("/api/reports/summary")).json() == {"total": 1}
            assert (await client.patch("/api/admin/people/person")).json() == user
            assert (await client.post("/api/users")).status_code == 201
            assert (await client.delete("/api/users/person")).status_code == 204
            assert (await client.get("/api/cart")).json()["total"] == 2660
            assert (await client.post("/api/cart/promo")).json()["discount"] == 200

            server.set_default_state("empty")
            assert (await client.get("/api/users")).json() == []
            invalid = await client.get("/api/users?_state=eror")
            assert (
                invalid.headers["X-Mock-Invalid-State"] == "eror"
                and invalid.json() == []
            )
            missing = await client.get("/api/missing?_state=unauthorized")
            assert (
                missing.status_code == 401
                and missing.headers["X-Mock-Unmatched"] == "true"
            )
            override = await client.get("/api/users?_state=error&_status=503")
            assert override.status_code == 503 and override.json() == {
                "error": "Internal server error"
            }
            server.set_state("GET /users", ResponseState("success"))
            assert (await client.get("/api/users?_state=error")).json() == [user]
            server.clear_state("GET /users")
            assert (
                await client.get("/api/users", headers={"X-Mock-State": "unauthorized"})
            ).status_code == 401
            preflight = await client.options("/api/users")
            assert (
                preflight.status_code == 204
                and preflight.headers["Access-Control-Allow-Origin"] == "*"
            )
    finally:
        await server.close()


async def test_mock_server_cli_resolves_workspace_fixtures_and_stops(tmp_path):
    workspace = tmp_path / "workspace"
    fixtures = workspace / "mlcl/templates/apps/demo/api/fixtures"
    fixtures.mkdir(parents=True)
    (fixtures / "widgets.json").write_text('[{"id":"example"}]', encoding="utf-8")
    working = workspace / "molecule/python"
    working.mkdir(parents=True)
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "molecule_api.mock_server_cli",
        "--app",
        "demo",
        "--port",
        "0",
        "--state",
        "empty",
        cwd=working,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert process.stdout is not None
        started = await asyncio.wait_for(process.stdout.readline(), 10)
        prefix = b"Mock API server running at "
        assert started.startswith(prefix)
        address = started[len(prefix) :].strip().decode()
        assert address.startswith("http://127.0.0.1:")
        async with AsyncClient(base_url=address) as client:
            assert (await client.get("/health")).json()["appType"] == "demo"
            assert (await client.get("/api/widgets")).json() == []
            response = await client.get("/api/widgets", params={"_state": "success"})
            assert response.json() == [{"id": "example"}]
    finally:
        if process.returncode is None:
            process.terminate()
        await asyncio.wait_for(process.communicate(), 5)
    assert process.returncode == 0
