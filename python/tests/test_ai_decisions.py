"""Decision bond registry, protocol receivers, and model composition."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import httpx
import pytest
from molecule_api.ai_decisions import AIDecisions, DecideInput
from molecule_api.bond import BondRegistry
from molecule_api.bonds.llm_decisions import LlmDecisions, extract_json_object
from molecule_api.bonds.molecule_decisions import MoleculeDecisions
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.systemone_decisions import (
    InternDecision,
    JeffDecisions,
    JevDecisions,
    KevDecisions,
    LayaDecisions,
    LiquidD1Decisions,
    SystemOneError,
    from_wire_response,
    to_wire_questions,
)
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets
from molecule_api.server import create_app

INPUT: DecideInput = {
    "state": {"subject": "Department fixture"},
    "questions": {
        "team": {
            "type": "choice",
            "instructions": "Which team?",
            "criteria": {"billing": "Payments", "technical": "Bugs"},
        },
        "severity": {
            "type": "score",
            "instructions": "How urgent?",
            "criteria": ["low", "high"],
        },
        "refund": {
            "type": "yesNo",
            "instructions": "Refund?",
            "criteria": {"yes": "Money back", "no": "Another request"},
        },
    },
    "minConfidence": 0.9,
}

WIRE = {
    "answers": {
        "team": {
            "choice": "technical",
            "probabilities": {"billing": 0.1, "technical": 0.9},
        },
        "severity": {"score": 0.8, "probabilities": {"0": 0.2, "1": 0.8}},
        "refund": {"noul": 0.12, "confidence": 0.03},
    },
    "model": "fixture-checkpoint",
    "usage": {"input_tokens": 18, "output_tokens": 3},
}


def test_named_decision_providers_register_their_hosted_and_local_configuration():
    providers = (
        JevDecisions(),
        LayaDecisions(),
        KevDecisions(),
        JeffDecisions(),
        InternDecision(),
        LiquidD1Decisions(),
        MoleculeDecisions(),
    )
    app = from_environment(
        SQLitePool(":memory:"),
        (),
        named_providers={
            "ai-decisions": {provider.name: provider for provider in providers}
        },
    )
    definitions = {
        item.key: item.required
        for item in Secrets(app.state.bonds).get_all_secret_definitions()
    }
    assert definitions["MOLECULE_API_KEY"] and definitions["TYPESAFE_API_KEY"]
    for key in (
        "JEFF_URL",
        "JEFF_API_KEY",
        "KEV_URL",
        "KEV_API_KEY",
        "LAYA_URL",
        "LAYA_API_KEY",
        "INTERN_DECISION_URL",
        "INTERN_DECISION_API_KEY",
        "LIQUID_API_KEY",
        "LIQUID_BASE_URL",
        "LIQUID_DECISIONS_URL",
    ):
        assert definitions[key] is False


def test_ai_decisions_registry():
    bonds = BondRegistry()
    decisions = AIDecisions(bonds)
    first, second = LayaDecisions(), KevDecisions()
    with pytest.raises(LookupError, match="not configured"):
        decisions.require_provider()
    bonds.bond("ai-decisions", "laya", first)
    assert decisions.require_provider() is first
    bonds.bond("ai-decisions", "kev", second)
    assert not decisions.has_provider()
    decisions.set_provider("laya", first)
    assert decisions.require_provider() is first
    assert decisions.get_provider_by_name("kev") is second
    assert decisions.get_all_providers() == {"laya": first, "kev": second}
    decisions.set_provider(second)
    assert decisions.require_provider() is second
    assert not AIDecisions(BondRegistry()).has_provider("laya")


def test_wire_answers_match_typescript_source():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds/ai-decisions"
    if node is None or not source.is_dir():
        pytest.skip("Requires the original decision wire functions and Node.js")
    script = """
import { readFileSync } from 'node:fs'
const { questions, confidence, response } = JSON.parse(readFileSync(0, 'utf8'))
const vendors = ['intern-decision', 'jeff', 'jev', 'kev', 'laya', 'liquid-d1']
const contracts = []
for (const vendor of vendors) {
  const { toWireQuestions, fromWireResponse } = await import(
    `${process.argv[1]}/${vendor}/src/wire.ts`
  )
  contracts.push([toWireQuestions(questions), fromWireResponse(questions, response, confidence)])
}
console.log(JSON.stringify(contracts))
"""
    output = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri()],
        input=json.dumps(
            {"questions": INPUT["questions"], "confidence": 0.9, "response": WIRE}
        ),
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )
    expected = [
        to_wire_questions(INPUT["questions"]),
        from_wire_response(INPUT["questions"], WIRE, 0.9),
    ]
    assert json.loads(output.stdout) == [expected] * 6


@pytest.fixture
def decision_receiver():
    calls = []
    key = uuid4().hex

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (
                    self.path,
                    request,
                    self.headers.get("Authorization") == f"Bearer {key}",
                    self.headers.get("x-fixture-tenant"),
                )
            )
            status, payload = 200, WIRE
            state = request.get("state")
            failures = {
                "over-budget": (402, "broker.error.budgetExceeded"),
                "too-large": (413, "hostedServices.error.inputTooLarge"),
                "rate-limited": (429, "broker.error.rateLimited"),
                "paused": (503, "broker.error.disabled"),
            }
            if state == "retry" and len(calls) == 1:
                status, payload = 503, {}
            elif state == "denied":
                status = 401
                payload = {
                    "errorKey": "hostedServices.error.tokenInvalid",
                    "error": key,
                }
            elif isinstance(state, str) and state in failures:
                status, code = failures[state]
                payload = {"errorKey": code, "error": key}
            elif self.path.endswith("/ai-decisions/decide"):
                payload = from_wire_response(
                    INPUT["questions"], WIRE, INPUT["minConfidence"]
                )
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Retry-After", "0.001")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", calls, key
        finally:
            server.shutdown()
            thread.join(timeout=2)


@pytest.mark.parametrize(
    ("provider", "path", "model", "image"),
    [
        (JevDecisions, "/v1/systemone", "jev-latest", None),
        (LayaDecisions, "/v1/systemone", None, None),
        (KevDecisions, "/v1/systemone", "kev-latest", None),
        (JeffDecisions, "/v1/systemone", "jeff-latest", "data:image/png;base64,YQ=="),
        (InternDecision, "/v1/decisions", None, {"type": "image/png", "data": "YQ=="}),
        (
            LiquidD1Decisions,
            "/decisions/v1/systemone",
            "d1",
            {"content_type": "image/png", "base64": "YQ=="},
        ),
    ],
)
async def test_systemone_loopback_contract(
    provider, path, model, image, decision_receiver, run_original_provider
):
    url, calls, api_key = decision_receiver
    original = {**INPUT, "state": "retry"}
    if image is not None:
        original["images"] = [{"mimeType": "image/png", "data": "YQ=="}]

    async def headers():
        return {"X-Fixture-Tenant": "decisions"}

    adapter = provider(base_url=url, api_key=api_key, headers=headers)
    result = await adapter.decide(original)
    assert result == from_wire_response(INPUT["questions"], WIRE, 0.9)
    assert len(calls) == 2 and calls[0] == calls[1]
    actual_path, body, authorized, tenant = calls[0]
    assert actual_path == path and authorized and tenant == "decisions"
    assert body == {
        "state": "retry",
        "questions": to_wire_questions(INPUT["questions"]),
        **({"model": model} if model else {}),
        **({"images": [image]} if image is not None else {}),
    }
    with pytest.raises(SystemOneError) as failure:
        await adapter.decide({**original, "state": "denied"})
    assert failure.value.status == 401 and api_key not in str(failure.value)
    override = {**original, "state": "custom-model", "model": "fixture-version"}
    custom = await adapter.decide(override)

    expected_wire = calls.copy()
    calls.clear()
    reference = await run_original_provider(
        f"bonds/ai-decisions/{adapter.name}",
        r"""
        const client = provider.createProvider({baseUrl:data.url, apiKey:data.key,
          headers:async () => ({'X-Fixture-Tenant':'decisions'})});
        const first = await client.decide(data.input);
        let denied = false;
        try { await client.decide({...data.input,state:'denied'}); }
        catch (error) { denied = /\b401\b/.test(error.message); }
        const custom = await client.decide(data.override);
        process.stdout.write(JSON.stringify({first,denied,custom}));
        """,
        {"url": url, "key": api_key, "input": original, "override": override},
        fixtures=(os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"),),
    )
    assert reference == {"first": result, "denied": True, "custom": custom}
    assert calls == expected_wire


async def test_provider_validation_late_keys_and_hosted_broker(
    decision_receiver, monkeypatch
):
    url, calls, key = decision_receiver
    images = [{"mimeType": "image/png", "data": "YQ=="}]
    for adapter in (JevDecisions(), LayaDecisions(), KevDecisions()):
        with pytest.raises(ValueError, match="text inputs"):
            await adapter.decide({**INPUT, "images": images})
    with pytest.raises(ValueError, match="at most four"):
        await JeffDecisions().decide({**INPUT, "images": images * 5})
    with pytest.raises(ValueError, match="between one byte"):
        await InternDecision().decide(
            {**INPUT, "images": [{"mimeType": "image/gif", "data": ""}]}
        )
    with pytest.raises(ValueError, match="text inputs"):
        await LiquidD1Decisions().decide(
            {**INPUT, "model": "d1:free", "images": images}
        )
    assert not calls
    local = LiquidD1Decisions(decisions_url=url)
    monkeypatch.setenv("LIQUID_API_KEY", key)
    await local.decide(INPUT)
    assert calls[-1][0] == "/v1/systemone" and calls[-1][2]
    with pytest.raises(ValueError, match="HTTPS"):
        MoleculeDecisions(services_url="http://public.example.test")
    hosted = MoleculeDecisions(services_url=url + "/services", api_key=key)
    result = await hosted.decide({**INPUT, "images": images, "model": "ignore-this"})
    assert calls[-1] == (
        "/services/ai-decisions/decide",
        {**INPUT, "images": images},
        True,
        None,
    )
    assert result["model"] == "fixture-checkpoint"
    with pytest.raises(MoleculeServiceError) as wrong_key:
        await hosted.decide({**INPUT, "state": "denied"})
    assert wrong_key.value.status == 401
    assert wrong_key.value.error_key == "hostedServices.error.tokenInvalid"
    assert key not in str(wrong_key.value)
    with pytest.raises(MoleculeServiceError) as oversized:
        await hosted.decide({**INPUT, "state": "😀" * 50_001})
    assert oversized.value.status == 413


async def test_molecule_decisions_matches_the_original_broker_wire(decision_receiver):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is required for the original decisions adapter")
    url, calls, key = decision_receiver
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-decisions/molecule/src/provider.ts"
    )
    config = {
        "servicesUrl": url + "/services/",
        "input": {
            **INPUT,
            "model": "self-hosted-selector",
            "images": [{"mimeType": "image/png", "data": "YQ=="}],
        },
    }
    script = """
import {readFileSync} from 'node:fs';
const {MoleculeDecisionsProvider} = await import(process.argv[1]);
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const provider = new MoleculeDecisionsProvider({
  servicesUrl: fixture.servicesUrl,
  apiKey: process.env.MOLECULE_TEST_BROKER_FIXTURE_KEY
});
process.stdout.write(JSON.stringify(await provider.decide(fixture.input)));
"""
    result = await asyncio.to_thread(
        subprocess.run,
        [node, "--input-type=module", "-e", script, source.as_uri()],
        input=json.dumps(config),
        env={**os.environ, "MOLECULE_TEST_BROKER_FIXTURE_KEY": key},
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    provider = MoleculeDecisions(services_url=config["servicesUrl"], api_key=key)
    assert await provider.decide(config["input"]) == json.loads(result.stdout)
    assert len(calls) == 2 and calls[0] == calls[1]

    signal = asyncio.Event()
    signal.set()
    with pytest.raises(asyncio.CancelledError):
        await provider.decide({**config["input"], "signal": signal})
    assert len(calls) == 2


@pytest.mark.parametrize(
    ("state", "status", "error_key"),
    [
        ("over-budget", 402, "broker.error.budgetExceeded"),
        ("too-large", 413, "hostedServices.error.inputTooLarge"),
        ("rate-limited", 429, "broker.error.rateLimited"),
        ("paused", 503, "broker.error.disabled"),
    ],
)
async def test_molecule_decisions_preserves_broker_refusal_metadata(
    decision_receiver, state, status, error_key
):
    url, calls, key = decision_receiver
    provider = MoleculeDecisions(services_url=url + "/services", api_key=key)
    with pytest.raises(MoleculeServiceError) as refused:
        await provider.decide({**INPUT, "state": state})
    assert len(calls) == 1 and calls[0][2]
    assert refused.value.status == status and refused.value.error_key == error_key
    if key in str(refused.value):
        pytest.fail("The broker diagnostic repeated a private fixture key")


async def test_signal_cancels_backoff_and_timeout_bounds_inflight():
    started = asyncio.Event()
    signal = asyncio.Event()

    async def retry(_request):
        started.set()
        return httpx.Response(529, headers={"Retry-After": "10"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(retry)) as client:
        adapter = KevDecisions(client=client)
        task = asyncio.create_task(adapter.decide({**INPUT, "signal": signal}))
        await started.wait()
        signal.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 0.5)
        with pytest.raises(TimeoutError):
            await KevDecisions(client=client, timeout_ms=5).decide(INPUT)


async def test_llm_decisions_composes_with_a_named_ai_bond_and_omits_temperature(
    tmp_path,
):
    requests = []

    class Model:
        name = "fixture"

        async def chat(self, params):
            requests.append(params)
            yield {
                "type": "text",
                "content": 'Answer: {"team":{"probabilities":{"billing":"0.2","technical":0.2}},',
            }
            yield {
                "type": "text",
                "content": '"severity":{"probabilities":[0,0]},"refund":{"probability":0.1}}',
            }
            yield {"type": "done", "usage": {"inputTokens": 18, "outputTokens": 3}}

    model = Model()
    adapter = LlmDecisions(ai_provider="fixture")
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(str(tmp_path / "decisions.sqlite")))
    bonds.bond("ai", "fixture", model)
    bonds.bond("ai-decisions", adapter)
    app = create_app(bonds)
    decisions = AIDecisions(app.state.bonds)
    signal = asyncio.Event()
    outcome = await decisions.decide(
        {
            **INPUT,
            "images": [{"mimeType": "image/png", "data": "YQ=="}],
            "model": "per-request",
            "signal": signal,
        }
    )
    assert requests[0]["model"] == "per-request" and requests[0]["signal"] is signal
    assert "temperature" not in requests[0] and requests[0]["stream"] is False
    assert requests[0]["messages"][0]["content"][0]["type"] == "image"
    assert outcome["answers"]["team"]["probabilities"] == {
        "billing": 0.5,
        "technical": 0.5,
    }
    assert outcome["answers"]["severity"]["score"] == 0.5
    assert outcome["answers"]["refund"]["answer"] is False
    assert outcome["usage"] == {"inputTokens": 18, "outputTokens": 3}
    assert (
        extract_json_object('preface\n```json\n{"brace":"}"}\n```') == '{"brace":"}"}'
    )
    assert extract_json_object("preface {") is None
