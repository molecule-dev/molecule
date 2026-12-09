"""Modal source, CLI and SDK contracts with an authenticated health fixture."""

import ast
import json
import os
import stat
import sys
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from molecule_api.bonds.modal_model_hosting import (
    ModalConfig,
    ModalModelHosting,
    RunResult,
    _run_modal,
    app_source,
    endpoint_url,
    gpu_for,
    resolve_modal_config,
)
from molecule_api.model_hosting import ModelEndpointSpec

SPEC: ModelEndpointSpec = {
    "name": "test-model",
    "image": "fixture/model:1",
    "port": 8080,
    "healthPath": "/ready",
    "command": ["serve", "--title", "name with ' and ü"],
    "env": {"LOG_FORMAT": "json"},
    "secretEnv": {"MODEL_KEY": "synthetic-fixture-secret"},
    "accelerator": {"kind": "gpu", "minVramGb": 24},
    "region": "us",
    "scaling": {
        "minInstances": 0,
        "maxInstances": 2,
        "idleTimeoutSeconds": 90,
        "concurrency": 3,
    },
    "access": "private",
}
CONFIG = ModalConfig(
    token_id="cli-fixture-id",
    token_secret="cli-fixture-secret",
    workspace="fixture",
    environment="preview",
    environment_suffix="testing",
    proxy_token_id="proxy-fixture-id",
    proxy_token_secret="proxy-fixture-secret",
    add_python="3.12",
    poll_interval_ms=1,
)


def test_modal_source_compiles_without_embedding_secret_values():
    source = app_source(SPEC, add_python="3.12", startup_timeout_seconds=222)
    module = ast.parse(source)
    serve = module.body[-1]
    assert isinstance(serve, ast.FunctionDef)
    assert serve.name == "serve"
    assert [ast.unparse(decorator) for decorator in serve.decorator_list] == [
        "app.function(image=image, gpu='L4', min_containers=0, max_containers=2, scaledown_window=90, timeout=86400, region='us', secrets=[modal.Secret.from_dict({'MODEL_KEY': os.environ['MOLECULE_MODAL_SECRET_0']})])",
        "modal.concurrent(max_inputs=3)",
        "modal.web_server(8080, startup_timeout=222, label='test-model', requires_proxy_auth=True)",
    ]
    assert isinstance(statement := serve.body[0], ast.Expr)
    assert isinstance(call := statement.value, ast.Call)
    assert ast.literal_eval(call.args[0]) == SPEC["command"]
    assert "synthetic-fixture-secret" not in source
    assert "add_python='3.12'" in source
    assert (
        gpu_for(
            {**SPEC, "accelerator": {"kind": "gpu", "minVramGb": 80, "model": "H100"}}
        )
        == "H100"
    )
    with pytest.raises(ValueError, match="no GPU"):
        gpu_for({**SPEC, "accelerator": {"kind": "gpu", "minVramGb": 300}})
    with pytest.raises(ValueError, match="command is required"):
        app_source({**SPEC, "command": []})
    assert resolve_modal_config(CONFIG, {"MODAL_WORKSPACE": "ignored"}) == CONFIG
    assert (
        resolve_modal_config(env={"MODAL_WORKSPACE": "fixture"}).workspace == "fixture"
    )
    with pytest.raises(ValueError, match="DNS label"):
        endpoint_url(ModalConfig(workspace="fixture.example.test/"), "test-model")


async def test_modal_cli_deploy_health_scaling_readback_and_idempotent_stop():
    deployed = False
    health_calls = 0
    directory = None
    logs = []

    async def runner(args, env, cwd):
        nonlocal deployed, directory
        assert env["MODAL_TOKEN_ID"] == "cli-fixture-id"
        assert env["MODAL_TOKEN_SECRET"] == "cli-fixture-secret"
        assert env["MODAL_ENVIRONMENT"] == "preview"
        if args == ("modal", "deploy", "app.py"):
            assert cwd is not None
            directory = cwd
            assert stat.S_IMODE(cwd.stat().st_mode) == 0o700
            assert "synthetic-fixture-secret" not in (cwd / "app.py").read_text()
            assert env["MOLECULE_MODAL_SECRET_0"] == "synthetic-fixture-secret"
            deployed = True
            return RunResult(0)
        assert "MOLECULE_MODAL_SECRET_0" not in env
        if args == ("modal", "app", "list", "--json"):
            entries = [{"description": "other-app", "state": "stopped"}]
            if deployed:
                entries.append(
                    {
                        "description": "test-model",
                        "state": "deployed",
                        "created_at": "2026-01-01",
                    }
                )
            return RunResult(0, json.dumps(entries))
        if args == ("modal", "app", "stop", "--yes", "--", "test-model"):
            if not deployed:
                return RunResult(1, stderr="app not found")
            deployed = False
            return RunResult(0)
        assert args[:2] == (sys.executable, "-c")
        assert "Function.from_name('test-model', 'serve')" in args[2]
        assert (
            "update_autoscaler(min_containers=1, max_containers=4, scaledown_window=120)"
            in args[2]
        )
        return RunResult(0)

    def health(request):
        nonlocal health_calls
        assert str(request.url) == "https://fixture-testing--test-model.modal.run/ready"
        assert request.headers["modal-key"] == "proxy-fixture-id"
        assert request.headers["modal-secret"] == "proxy-fixture-secret"
        health_calls += 1
        return httpx.Response(503 if health_calls == 1 else 204)

    provider = ModalModelHosting(
        CONFIG, runner=runner, transport=httpx.MockTransport(health)
    )
    endpoint = await provider.deploy(SPEC, {"timeoutMs": 1000, "log": logs.append})
    assert endpoint["status"] == "ready"
    assert endpoint["accelerator"] == SPEC["accelerator"]
    assert health_calls == 2
    assert isinstance(directory, Path) and not directory.exists()
    assert all("secret" not in log for log in logs)
    endpoint = await provider.get("test-model")
    assert endpoint is not None and endpoint["createdAt"] == "2026-01-01"
    assert await provider.auth_headers("test-model") == {
        "Modal-Key": "proxy-fixture-id",
        "Modal-Secret": "proxy-fixture-secret",
    }
    with pytest.raises(ValueError, match="redeploy"):
        await provider.scale("test-model", SPEC["scaling"])
    scaling = {"minInstances": 1, "maxInstances": 4, "idleTimeoutSeconds": 120}
    assert (await provider.scale("test-model", scaling))["scaling"] == scaling
    assert (await provider.list())[0]["scaling"] == scaling
    await provider.remove("test-model")
    await provider.remove("test-model")
    assert await provider.get("test-model") is None
    estimate = await provider.estimate(
        SPEC, {"requestsPerDay": 11, "busyMsPerRequest": 1000}
    )
    assert estimate["monthly"] == 0.08
    with pytest.raises(ValueError, match="no verified list price"):
        await provider.estimate(
            {**SPEC, "accelerator": {"kind": "gpu", "minVramGb": 80, "model": "H100"}},
            {"requestsPerDay": 11, "busyMsPerRequest": 1000},
        )


async def test_modal_failure_is_redacted_and_real_runner_uses_argv():
    async def runner(args, env, cwd):
        return RunResult(2, stderr="synthetic-fixture-secret from diagnostic")

    with pytest.raises(RuntimeError, match=r"deploy failed \(exit 2\)") as error:
        await ModalModelHosting(CONFIG, runner=runner).deploy(SPEC)
    assert "synthetic-fixture-secret" not in str(error.value)
    with pytest.raises(RuntimeError, match="MODAL_PROXY_TOKEN_ID"):
        await ModalModelHosting(
            ModalConfig(token_id="test", token_secret="test", workspace="test"),
            runner=runner,
        ).deploy(SPEC)
    result = await _run_modal(
        (
            sys.executable,
            "-I",
            "-c",
            "import os, sys; print(os.environ[sys.argv[1]])",
            "FIXTURE_VALUE",
        ),
        {"FIXTURE_VALUE": "single argument; with spaces"},
        None,
    )
    assert result == RunResult(0, "single argument; with spaces\n", "")


async def test_modal_original_cli_and_endpoint_lifecycle_match(
    run_original_provider, tmp_path
):
    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixture:
        pytest.skip("The original model-hosting runtime packages are required")
    executable = tmp_path / "modal"
    executable.write_text(
        f"#!{sys.executable}\n"
        + """
from pathlib import Path
import ast
import json
import os
import sys

root = Path(__file__).resolve().parent
state = root / 'deployed'
trace = root / 'trace.ndjson'
argv = sys.argv[1:]
assert os.environ.get('MODAL_TOKEN_ID') == 'cli-fixture-id'
assert os.environ.get('MODAL_TOKEN_SECRET') == 'cli-fixture-secret'
assert os.environ.get('MODAL_ENVIRONMENT') == 'preview'
details = {}
if argv == ['deploy', 'app.py']:
    source = Path('app.py').read_text()
    app = ast.parse(source)
    function = next(node for node in app.body if isinstance(node, ast.FunctionDef))
    details = {
        'operation':'deploy',
        'command':ast.literal_eval(function.body[0].value.args[0]),
        'functionArgs':[kw.arg for kw in function.decorator_list[0].keywords],
        'tokenBound':os.environ.get('MOLECULE_MODAL_SECRET_0') == 'synthetic-fixture-secret',
        'sourceContainsToken':'synthetic-fixture-secret' in source,
        'sourceReadsEnv':'MOLECULE_MODAL_SECRET_0' in source,
        'startupTimeout':next(kw.value.value for kw in function.decorator_list[-1].keywords
                              if kw.arg == 'startup_timeout'),
    }
    (root / 'app-directory').write_text(str(Path.cwd()))
    state.touch()
elif argv == ['app', 'list', '--json']:
    details = {'operation':'list'}
    print(json.dumps([{'description':'test-model','state':'deployed',
                       'created_at':'2026-01-01'}] if state.exists() else []))
elif argv == ['app', 'stop', '--yes', '--', 'test-model']:
    details = {'operation':'remove'}
    state.unlink(missing_ok=True)
elif len(argv) == 2 and argv[0] == '-c':
    script = ast.parse(argv[1])
    args = script.body[-1].value.keywords
    details = {'operation':'scale', 'bounds':{arg.arg:arg.value.value for arg in args}}
else:
    sys.exit(3)
if details['operation'] != 'deploy':
    assert 'MOLECULE_MODAL_SECRET_0' not in os.environ
with trace.open('a') as stream:
    stream.write(json.dumps(details)+'\\n')
"""
    )
    executable.chmod(0o700)
    trace = tmp_path / "trace.ndjson"
    directory = tmp_path / "app-directory"
    scaling = {"minInstances": 1, "maxInstances": 4, "idleTimeoutSeconds": 120}
    health_calls = []

    def health(request):
        health_calls.append(
            {
                "url": str(request.url),
                "authorized": request.headers.get("modal-key") == CONFIG.proxy_token_id
                and request.headers.get("modal-secret") == CONFIG.proxy_token_secret,
            }
        )
        return httpx.Response(204)

    provider = ModalModelHosting(
        replace(CONFIG, modal_bin=str(executable), python_bin=str(executable)),
        transport=httpx.MockTransport(health),
    )
    deployed = await provider.deploy(SPEC, {"timeoutMs": 1000})
    assert not Path(directory.read_text()).exists()
    scaled = await provider.scale(SPEC["name"], scaling)
    listed = await provider.list()
    await provider.remove(SPEC["name"])
    await provider.remove(SPEC["name"])
    assert await provider.get(SPEC["name"]) is None
    operations = [json.loads(line) for line in trace.read_text().splitlines()]
    assert operations[0]["tokenBound"] and operations[0]["sourceReadsEnv"]
    assert not operations[0]["sourceContainsToken"]
    trace.unlink()

    original = await run_original_provider(
        "bonds/model-hosting/modal",
        r"""
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        const health = [];
        globalThis.fetch = async (url, options) => {
          const headers = new Headers(options.headers);
          health.push({url,authorized:
            headers.get('modal-key')==='proxy-fixture-id' &&
            headers.get('modal-secret')==='proxy-fixture-secret'});
          if (options.redirect !== 'manual') throw new Error('unsafe health redirect policy');
          return new Response(null,{status:204});
        };
        const host = provider.createProvider({
          modalBin:data.executable, pythonBin:data.executable,
          tokenId:'cli-fixture-id',tokenSecret:'cli-fixture-secret',
          workspace:'fixture',environment:'preview',environmentSuffix:'testing',
          proxyTokenId:'proxy-fixture-id',proxyTokenSecret:'proxy-fixture-secret',addPython:'3.12',
        });
        const deployed = await host.deploy(data.spec,{timeoutMs:1000});
        const root = path.dirname(data.executable);
        const directory = await fs.readFile(path.join(root,'app-directory'),'utf8');
        let cleanup = false;
        try { await fs.stat(directory); } catch (error) { cleanup = error.code === 'ENOENT'; }
        const scaled = await host.scale(data.spec.name,data.scaling);
        const listed = await host.list();
        await host.remove(data.spec.name);
        await host.remove(data.spec.name);
        const removed = await host.get(data.spec.name) === null;
        const operations = (await fs.readFile(path.join(root,'trace.ndjson'),'utf8'))
          .trim().split('\n').map(JSON.parse);
        process.stdout.write(JSON.stringify({deployed,scaled,listed,health,cleanup,removed,operations}));
        """,
        {"executable": str(executable), "spec": SPEC, "scaling": scaling},
        fixtures=(fixture,),
    )
    assert original["deployed"] == deployed
    assert original["scaled"] == scaled
    assert original["listed"] == listed
    assert original["removed"] and original["cleanup"]
    assert original["health"] == health_calls
    assert original["operations"] == operations
