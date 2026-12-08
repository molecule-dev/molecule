"""External authentication delegates JWT verification to the issuer."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.supabase_external_auth import SupabaseExternalAuth
from molecule_api.external_auth import ExternalAuth


@pytest.fixture
def supabase(monkeypatch):
    received = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            key, token = self.headers.get("apikey"), self.headers.get("Authorization")
            received.append(
                (
                    self.command,
                    url.path,
                    parse_qs(url.query),
                    key,
                    token,
                    self.headers.get("Accept-Profile"),
                )
            )
            if url.path == "/auth/v1/user" and key == "sb_publishable_fixture":
                status, response = {
                    "Bearer signed-fixture": (
                        200,
                        {"id": "verified-user", "email": "fixture@example.test"},
                    ),
                    "Bearer no-email": (200, {"id": "linked-user"}),
                    "Bearer incomplete": (200, {"email": "unknown@example.test"}),
                }.get(token, (401, {"message": "Invalid or expired token"}))
            elif url.path == "/rest/v1/profiles":
                status, response = 200, [{"enabled": key == "sb_secret_fixture"}]
            else:
                status, response = 403, {}
            body = json.dumps(response).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_PATCH(self):
            url = urlsplit(self.path)
            key, token = self.headers.get("apikey"), self.headers.get("Authorization")
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(
                (
                    self.command,
                    url.path,
                    parse_qs(url.query),
                    key,
                    token,
                    self.headers.get("Content-Profile"),
                    body,
                    self.headers.get("Prefer"),
                )
            )
            status = (
                200
                if url.path == "/rest/v1/profiles" and key == "sb_secret_fixture"
                else 403
            )
            encoded = json.dumps([body] if status == 200 else {}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            for key in (
                "SUPABASE_URL",
                "SUPABASE_ANON_KEY",
                "VITE_SUPABASE_ANON_KEY",
                "SUPABASE_SERVICE_ROLE_KEY",
            ):
                monkeypatch.delenv(key, raising=False)
            monkeypatch.setenv(
                "VITE_SUPABASE_URL", f"http://127.0.0.1:{server.server_port}"
            )
            monkeypatch.setenv(
                "VITE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture"
            )
            yield received
        finally:
            server.shutdown()
            worker.join()


async def test_external_auth_delegation_and_supabase_issuer_verification(supabase):
    external = ExternalAuth(BondRegistry())
    assert not external.has_provider()
    with pytest.raises(LookupError, match="No external-auth provider bonded"):
        await external.verify_user_token("")
    provider = SupabaseExternalAuth()
    external.set_provider(provider)
    assert external.has_provider() and external.get_provider() is provider
    for invalid in ("", "bad token", "invalid\r\n", "×"):
        assert await external.verify_user_token(invalid) is None
    assert supabase == []
    assert await external.verify_user_token("signed-fixture") == {
        "userId": "verified-user",
        "email": "fixture@example.test",
    }
    assert await external.verify_user_token("no-email") == {"userId": "linked-user"}
    assert await external.verify_user_token("incomplete") is None
    assert await external.verify_user_token("expired-fixture") is None
    assert len(supabase) == 4 and all(call[1] == "/auth/v1/user" for call in supabase)


async def test_supabase_distinct_scopes_lazy_settings_and_postgrest(supabase):
    provider = SupabaseExternalAuth()
    anon = provider.get_anon_client()
    assert provider.get_anon_client() is anon and not provider.has_service_role()
    with pytest.raises(ValueError, match="SUPABASE_SERVICE_ROLE_KEY"):
        provider.get_service_client()
    assert await anon.request_table(
        "profiles", token="signed-fixture", query={"id": "eq.123"}, schema="demo"
    ) == [{"enabled": False}]
    assert supabase[-1] == (
        "GET",
        "/rest/v1/profiles",
        {"id": ["eq.123"]},
        "sb_publishable_fixture",
        "Bearer signed-fixture",
        "demo",
    )
    provider.configure_supabase({"serviceRoleKey": "sb_secret_fixture"})
    service = provider.get_service_client()
    assert provider.has_service_role() and provider.get_service_client() is service
    assert await service.request_table("profiles") == [{"enabled": True}]
    assert supabase[-1][3:5] == ("sb_secret_fixture", None)
    assert "sb_secret_fixture" not in repr(service)
    assert provider.get_anon_client() is not anon
    with pytest.raises(ValueError, match="identifiers"):
        await anon.request_table("../profiles")
    provider.reset_supabase()
    assert not provider.has_service_role()
    provider.configure_supabase({"url": "http://example.org/?private-diagnostic"})
    with pytest.raises(ValueError, match="requires HTTPS") as error:
        provider.get_anon_client()
    assert "private-diagnostic" not in str(error.value)


async def test_supabase_matches_original_client_and_auth_contract(
    supabase, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_SUPABASE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Supabase JavaScript SDK fixture is required")
    tokens = ["", "signed-fixture", "no-email", "incomplete", "expired-fixture"]
    reference = await run_original_provider(
        "bonds/external-auth/supabase",
        """
        process.env.VITE_SUPABASE_URL = data.url;
        process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_fixture';
        const identities = [];
        for (const token of data.tokens) identities.push(await provider.provider.verifyUserToken(token));
        const anon = provider.getAnonClient();
        const cached = provider.getAnonClient() === anon;
        const roleBefore = provider.hasServiceRole();
        let missingRole = false;
        try { provider.getServiceClient(); }
        catch (error) { missingRole = error.message.includes('SUPABASE_SERVICE_ROLE_KEY'); }
        const anonRows = await anon.schema('demo').from('profiles').select().eq('id', '123');
        provider.configureSupabase({serviceRoleKey:'sb_secret_fixture'});
        const service = provider.getServiceClient();
        const adminRows = await service.from('profiles').select();
        const updated = await service.schema('demo').from('profiles').update({enabled:false}).eq('id','123').select();
        const roleAfter = provider.hasServiceRole() && provider.getServiceClient() === service;
        const invalidated = provider.getAnonClient() !== anon;
        provider.resetSupabase();
        process.stdout.write(JSON.stringify({identities, cached, roleBefore, missingRole,
          anonRows:anonRows.data, adminRows:adminRows.data, updated:updated.data, roleAfter, invalidated,
          reset:!provider.hasServiceRole()}));
        """,
        {"url": os.environ["VITE_SUPABASE_URL"], "tokens": tokens},
        fixtures=(fixture,),
    )
    original_requests = list(supabase)
    supabase.clear()
    provider = SupabaseExternalAuth()
    identities = [await provider.verify_user_token(token) for token in tokens]
    anon = provider.get_anon_client()
    cached = provider.get_anon_client() is anon
    role_before = provider.has_service_role()
    with pytest.raises(ValueError, match="SUPABASE_SERVICE_ROLE_KEY"):
        provider.get_service_client()
    anon_rows = await anon.request_table(
        "profiles", schema="demo", query={"select": "*", "id": "eq.123"}
    )
    provider.configure_supabase({"serviceRoleKey": "sb_secret_fixture"})
    service = provider.get_service_client()
    admin_rows = await service.request_table("profiles", query={"select": "*"})
    updated = await service.request_table(
        "profiles",
        method="PATCH",
        query={"select": "*", "id": "eq.123"},
        body={"enabled": False},
        schema="demo",
    )
    role_after = (
        provider.has_service_role() and provider.get_service_client() is service
    )
    invalidated = provider.get_anon_client() is not anon
    provider.reset_supabase()
    assert reference == {
        "identities": identities,
        "cached": cached,
        "roleBefore": role_before,
        "missingRole": True,
        "anonRows": anon_rows,
        "adminRows": admin_rows,
        "updated": updated,
        "roleAfter": role_after,
        "invalidated": invalidated,
        "reset": not provider.has_service_role(),
    }

    def wire(calls):
        return [
            (
                method,
                path,
                query,
                "admin" if key == "sb_secret_fixture" else "anon",
                auth if path.startswith("/auth/") else auth in (None, f"Bearer {key}"),
                schema,
                *write,
            )
            for method, path, query, key, auth, schema, *write in calls
        ]

    assert wire(supabase) == wire(original_requests)
