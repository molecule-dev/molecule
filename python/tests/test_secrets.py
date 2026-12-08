"""Verify redacted reports, private dotenv layers, and vault authorization."""

import asyncio
import json
import os
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from urllib.parse import parse_qs, unquote, urlsplit

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.env_secrets import EnvSecrets
from molecule_api.bonds.remote_secrets import (
    DopplerSecrets,
    MoleculeVaultSecrets,
    SecretsAccessDenied,
    SecretsRequestError,
)
from molecule_api.secrets import SecretDefinition, Secrets, log_config_report


async def test_secret_registry_scopes_definitions_and_reports_presence(
    monkeypatch, caplog
):
    bonds = BondRegistry()
    access = Secrets(bonds)
    token = secrets.token_urlsafe(16)
    monkeypatch.setenv("PARITY_TOKEN", token)
    monkeypatch.delenv("PARITY_REQUIRED", raising=False)
    monkeypatch.delenv("PARITY_OPTIONAL", raising=False)
    monkeypatch.delenv("PARITY_DEFAULT", raising=False)
    definitions = [
        SecretDefinition("PARITY_TOKEN", "API access", pattern=r"^[a-zA-Z0-9_-]+$"),
        SecretDefinition(
            "PARITY_REQUIRED",
            "Access to the report",
            help_url="https://example.test/keys",
        ),
        SecretDefinition("PARITY_OPTIONAL", "Extra metadata", required=False),
        SecretDefinition("PARITY_DEFAULT", "Default mode", default="local"),
    ]
    access.register_secrets(definitions)
    second = Secrets(bonds)
    assert second.get_secret_definitions([definitions[0].key, "unknown"]) == [
        definitions[0]
    ]
    assert Secrets(BondRegistry()).get_secret_definition(definitions[0].key) is None
    assert await second.get_required("PARITY_TOKEN") == token
    assert await second.get_many(["PARITY_TOKEN", "PARITY_REQUIRED"]) == {
        "PARITY_TOKEN": token,
        "PARITY_REQUIRED": None,
    }
    with pytest.raises(LookupError, match="PARITY_REQUIRED"):
        await second.get_required("PARITY_REQUIRED")
    assert not await access.is_configured(definitions)
    validation = await access.validate(definitions)
    assert [item.valid for item in validation] == [True, False, True, False]
    assert validation[0].value == "***"
    assert token not in repr(validation)

    report = await access.build_config_report([item.key for item in definitions])
    assert [entry.status for entry in report.entries] == [
        "set",
        "missing",
        "missing",
        "default",
    ]
    assert (
        not report.ok
        and len(report.missing_required) == len(report.missing_optional) == 1
    )
    assert log_config_report(report) is report
    assert "PARITY_REQUIRED" in caplog.text
    assert "https://example.test/keys" in caplog.text
    assert token not in caplog.text and token not in repr(report)
    failure = access.config_not_configured_error("PARITY_REQUIRED", "reports")
    assert failure.status == 503 and failure.key == "config.notConfigured"
    assert "https://example.test/keys" in str(failure)


async def test_dotenv_layer_persistence_permissions_and_concurrent_writes(
    tmp_path, monkeypatch
):
    baseline = tmp_path / "base.env"
    writable = tmp_path / "actual.env"
    link = tmp_path / "override.env"
    link.symlink_to(writable)
    baseline.write_text("PARITY_DEMO=base\nPARITY_FALLBACK=base-only\n")
    writable.write_text("PARITY_DEMO=layer\nPARITY_QUOTED='literal\\n'\n")
    monkeypatch.setenv("PARITY_DEMO", "process")
    for key in ("PARITY_A", "PARITY_B", "PARITY_FALLBACK", "PARITY_QUOTED"):
        monkeypatch.delenv(key, raising=False)
    earlier = baseline.read_bytes()
    layers = [baseline, tmp_path / "missing.env", link]
    normal = EnvSecrets(layers=layers)
    layer_first = EnvSecrets(layers=layers, override=True)
    assert await normal.is_available()
    assert await normal.get("PARITY_DEMO") == "process"
    assert await layer_first.get("PARITY_DEMO") == "layer"
    assert await layer_first.get("PARITY_QUOTED") == r"literal\n"
    await normal.sync_to_env(["PARITY_DEMO", "PARITY_FALLBACK"])
    assert (
        os.environ["PARITY_DEMO"] == "process"
        and os.environ["PARITY_FALLBACK"] == "base-only"
    )

    quoted = 'a "quoted" # value\nwith/a\\tab\there\r'
    await asyncio.gather(
        layer_first.set("PARITY_A", quoted), layer_first.set("PARITY_B", "second")
    )
    assert link.is_symlink() and (writable.stat().st_mode & 0o777) == 0o600
    assert baseline.read_bytes() == earlier
    assert await layer_first.get_many(["PARITY_A", "PARITY_B"]) == {
        "PARITY_A": quoted,
        "PARITY_B": "second",
    }
    await layer_first.delete("PARITY_DEMO")
    assert "PARITY_DEMO" not in os.environ
    assert await layer_first.get("PARITY_DEMO") == "base"
    with pytest.raises(ValueError, match="Invalid environment variable name"):
        await layer_first.set("BAD=NAME", "value")
    with pytest.raises(ValueError, match="cannot contain NUL"):
        await layer_first.set("PARITY_A", "\0")
    assert not list(tmp_path.glob(".*.tmp"))


@pytest.fixture
def vault_stub():
    token = secrets.token_urlsafe(16)
    value = secrets.token_urlsafe(16)
    state = {
        "status": 200,
        "values": {"PARITY_A": value, "PARITY_B": "second"},
        "requests": [],
    }
    started, release = Event(), Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def handle_request(self):
            target = urlsplit(self.path)
            path = target.path
            query = parse_qs(target.query)
            state["requests"].append((self.command, path, query))
            status = state["status"]
            values = state["values"]
            if self.headers.get("Authorization") != f"Bearer {token}":
                status = 401
            if (
                path.startswith("/vault/")
                and self.headers.get("X-Molecule-App-Id") != "test-app"
            ):
                status = 403
            if status != 200:
                # The provider must discard upstream failures that echo private values.
                output = {"error": token, "secret": value}
            elif self.command in {"PUT", "DELETE"}:
                key = unquote(path.rsplit("/", 1)[1])
                if self.command == "PUT":
                    values[key] = json.loads(
                        self.rfile.read(int(self.headers["Content-Length"]))
                    )["value"]
                else:
                    values.pop(key, None)
                output = {}
            elif self.command == "POST":
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if (
                    body.get("project") != "example-project"
                    or body.get("config") != "dev"
                ):
                    status = 400
                else:
                    values.update(body["secrets"])
                output = {}
            elif path.startswith("/vault"):
                keys = query.get("keys", [""])[0].split(",")
                output = {key: values[key] for key in keys if key in values}
                if keys == ["PARITY_SLOW"]:
                    output = {"PARITY_SLOW": value}
                    started.set()
                    release.wait(5)
            else:
                output = values
            body = json.dumps(output).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = handle_request
        do_PUT = handle_request
        do_DELETE = handle_request
        do_POST = handle_request

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield (
                f"http://127.0.0.1:{server.server_port}",
                token,
                value,
                state,
                started,
                release,
            )
        finally:
            release.set()
            server.shutdown()
            worker.join()


async def test_doppler_cache_mutations_fallback_and_denial(
    vault_stub, monkeypatch, caplog
):
    url, token, value, state, *_rest = vault_stub
    monkeypatch.setenv("PARITY_A", "environment-fallback")
    monkeypatch.delenv("PARITY_B", raising=False)
    client = DopplerSecrets(
        token,
        project="example-project",
        config="dev",
        base_url=f"{url}/v3",
    )
    assert await client.is_available()
    assert await client.get("PARITY_A") == value
    assert len(state["requests"]) == 1
    assert state["requests"][0] == (
        "GET",
        "/v3/configs/config/secrets/download",
        {"format": ["json"], "project": ["example-project"], "config": ["dev"]},
    )
    await client.set("PARITY_B", "updated")
    assert await client.get("PARITY_B") == "updated"
    await client.sync_to_env(["PARITY_B"])
    assert os.environ["PARITY_B"] == "updated"
    await client.delete("PARITY_B")
    assert await client.get("PARITY_B") == ""

    state["status"] = 401
    assert not await client.is_available()
    with pytest.raises(SecretsAccessDenied) as denied:
        await client.get("PARITY_A")
    assert token not in str(denied.value)
    state["status"] = 503
    with pytest.raises(SecretsAccessDenied):
        await client.get("PARITY_A")
    state["status"] = 200
    assert await client.get("PARITY_A") == value
    state["status"] = 503
    fallback = DopplerSecrets(token, cache_ttl_ms=0, base_url=url)
    assert await fallback.get("PARITY_A") == "environment-fallback"
    monkeypatch.setenv("DOPPLER_FALLBACK_TO_ENV", "no")
    with pytest.raises(SecretsRequestError):
        await DopplerSecrets(token, base_url=url).get("PARITY_A")
    assert token not in caplog.text and value not in caplog.text


async def test_molecule_vault_keyed_cache_and_access_denial_race(
    vault_stub, monkeypatch, caplog
):
    url, token, value, state, started, release = vault_stub
    monkeypatch.setenv("PARITY_A", "environment-fallback")
    monkeypatch.delenv("PARITY_B", raising=False)
    client = MoleculeVaultSecrets(token, app_id="test-app", vault_url=f"{url}/vault")
    assert await client.get_many(["PARITY_A", "PARITY_MISSING"]) == {
        "PARITY_A": value,
        "PARITY_MISSING": None,
    }
    assert await client.get("PARITY_MISSING") is None
    assert len(state["requests"]) == 1
    assert await client.get("PARITY_B") == "second"
    assert len(state["requests"]) == 2
    await client.set("PARITY_B", "updated")
    await client.sync_to_env(["PARITY_B"])
    assert os.environ["PARITY_B"] == "updated"
    await client.delete("PARITY_B")
    assert await client.get("PARITY_B") is None
    with pytest.raises(ValueError, match="Invalid vault secret key"):
        await client.delete("..")

    pending = asyncio.create_task(client.get("PARITY_SLOW"))
    assert await asyncio.to_thread(started.wait, 1)
    state["status"] = 403
    assert not await client.is_available()
    release.set()
    with pytest.raises(SecretsAccessDenied):
        await pending
    state["status"] = 503
    with pytest.raises(SecretsAccessDenied):
        await client.get("PARITY_A")
    state["status"] = 200
    assert await client.get("PARITY_A") == value

    stale = MoleculeVaultSecrets(
        token, app_id="test-app", vault_url=f"{url}/vault", cache_ttl_ms=0
    )
    assert await stale.get("PARITY_A") == value
    state["status"] = 503
    assert await stale.get("PARITY_A") == value
    fresh = MoleculeVaultSecrets(
        token, app_id="test-app", vault_url=f"{url}/vault", stale_while_error=False
    )
    assert await fresh.get("PARITY_A") == "environment-fallback"
    assert token not in caplog.text and value not in caplog.text


@pytest.mark.parametrize("service", ["doppler", "molecule"])
async def test_remote_secrets_match_original_loopback(
    service,
    vault_stub,
    run_original_provider,
    monkeypatch,
):
    fixtures = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixtures:
        pytest.skip("The original provider dependencies are required")
    origin, token, value, state, *_ = vault_stub
    credentials = state["values"].copy()
    monkeypatch.delenv("PARITY_B", raising=False)
    reference = await run_original_provider(
        f"bonds/secrets/{service}",
        """
        let subject;
        if (data.service === 'doppler') {
          const fetch = globalThis.fetch;
          globalThis.fetch = (input, options) => {
            const url = new URL(input);
            if (url.origin !== 'https://api.doppler.com' || !url.pathname.startsWith('/v3/')) {
              throw new Error('Unexpected Doppler test endpoint');
            }
            return fetch(data.origin + url.pathname + url.search, options);
          };
          subject = provider.createDopplerProvider({
            token: data.token, project: 'example-project', config: 'dev',
          });
        } else {
          subject = provider.createMoleculeSecretsProvider({
            token: data.token, appId: 'test-app', vaultUrl: data.origin + '/vault',
          });
        }
        const healthy = await subject.isAvailable();
        const prior = await subject.getMany(['PARITY_A', 'PARITY_MISSING']);
        const unchanged = prior.PARITY_A === data.value;
        const missing = prior.PARITY_MISSING === undefined && await subject.get('PARITY_MISSING') === undefined;
        const second = await subject.get('PARITY_B') === 'second';
        await subject.set('PARITY_B', 'updated');
        const updated = await subject.get('PARITY_B') === 'updated';
        await subject.syncToEnv(['PARITY_B']);
        const synced = process.env.PARITY_B === 'updated';
        await subject.delete('PARITY_B');
        const removed = await subject.get('PARITY_B') === (data.service === 'doppler' ? '' : undefined);
        process.stdout.write(JSON.stringify({healthy, unchanged, missing, second, updated, synced, removed}));
        """,
        {"service": service, "origin": origin, "token": token, "value": value},
        fixtures=(fixtures,),
    )
    original_requests = state["requests"].copy()
    state["values"] = credentials
    state["requests"].clear()
    if service == "doppler":
        subject = DopplerSecrets(
            token, project="example-project", config="dev", base_url=origin + "/v3"
        )
    else:
        subject = MoleculeVaultSecrets(
            token, app_id="test-app", vault_url=origin + "/vault"
        )
    healthy = await subject.is_available()
    prior = await subject.get_many(["PARITY_A", "PARITY_MISSING"])
    unchanged = prior["PARITY_A"] == value
    missing = (
        prior["PARITY_MISSING"] is None and await subject.get("PARITY_MISSING") is None
    )
    second = await subject.get("PARITY_B") == "second"
    await subject.set("PARITY_B", "updated")
    updated = await subject.get("PARITY_B") == "updated"
    await subject.sync_to_env(["PARITY_B"])
    synced = os.getenv("PARITY_B") == "updated"
    await subject.delete("PARITY_B")
    removed = await subject.get("PARITY_B") == ("" if service == "doppler" else None)
    assert reference == {
        "healthy": healthy,
        "unchanged": unchanged,
        "missing": missing,
        "second": second,
        "updated": updated,
        "synced": synced,
        "removed": removed,
    }
    assert all(reference.values()) and original_requests == state["requests"]


@pytest.mark.skipif(
    not os.getenv("DOPPLER_TOKEN"),
    reason="DOPPLER_TOKEN is required for live verification",
)
async def test_doppler_live():
    assert await DopplerSecrets(
        project=os.getenv("DOPPLER_PROJECT"), config=os.getenv("DOPPLER_CONFIG")
    ).is_available()


@pytest.mark.skipif(
    not os.getenv("MOLECULE_VAULT_TOKEN"),
    reason="MOLECULE_VAULT_TOKEN is required for live verification",
)
async def test_molecule_vault_live():
    assert await MoleculeVaultSecrets().is_available()
