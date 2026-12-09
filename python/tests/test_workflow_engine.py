"""Verify safe condition semantics and workflow execution through app bonds."""

import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest
from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.workflow_conditions import (
    safe_evaluate_condition,
    unsafe_evaluate_condition,
)
from molecule_api.workflow_engine import create_workflow_engine


def test_safe_conditions_match_typescript():
    node = shutil.which("node")
    reference = (
        Path(__file__).resolve().parents[2]
        / "packages/api/ai/workflow-engine/src/safe-evaluator.ts"
    )
    if node is None or not reference.is_file():
        pytest.skip("Node and the original TypeScript condition evaluator are required")
    context = {
        "count": 3,
        "name": "sample",
        "empty": [],
        "emoji": "😀",
        "flag": False,
        "nil": None,
        "rows": [{"ok": True}],
        "key": "name",
        "missing": {},
    }
    expressions = [
        "$.count >= 3 && $.name == 'sample'",
        "$.rows[0].ok === true",
        "$.rows.length === 1",
        "$.empty && true",
        "$.flag === 0",
        "$.flag == 0",
        "$.missing.none == null",
        "$.nil === undefined",
        "$.rows[$.count].unknown === undefined",
        "$.emoji.length === 2",
        "$.count == '0x3'",
        "($.count > -2 && !$.flag) || false",
        "$.count <= '3'",
        "$[$.key] === 'sample'",
        "$.name > 'a'",
        "true || false && false",
        "'x\\t' === 'x\t'",
        "$.count = 0",
        "$.name(",
        "$.count + 1",
        "$.rows[",
        "!",
        "$.name === 'unterminated",
        "unrecognized",
    ]
    script = """
      const { safeEvaluateCondition } = await import(process.argv[1]);
      const [expressions, context] = JSON.parse(process.argv[2]);
      console.log(JSON.stringify(expressions.map((text) => safeEvaluateCondition(text, context))));
    """
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            reference.as_uri(),
            json.dumps([expressions, context]),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    assert [
        safe_evaluate_condition(value, context) for value in expressions
    ] == json.loads(result.stdout)


@pytest.fixture
def workflow_receiver():
    requests = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def date_time_string(self, timestamp=None):
            return "Wed, 01 Apr 2026 12:00:00 GMT"

        def do_POST(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            requests.append(
                (self.path, self.headers.get("X-Workflow-Id"), json.loads(data))
            )
            self.send_response(201)
            data = b'{"result":"confirmed"}'
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.send_response(404)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join(timeout=5)


async def test_workflow_methods_templates_and_trace(workflow_receiver):
    endpoint, calls = workflow_receiver
    bonds = BondRegistry()
    prompts = []

    class ChatFixture:
        name = "fixture"

        async def chat(self, request):
            prompts.append(request)
            yield {"type": "text", "content": "Status "}
            yield {"type": "keep_alive"}
            yield {"type": "text", "content": "recorded."}

    async def trigger(context):
        return {"region": "test", "score": 7, "accepted": context["ticket"] == "A1"}

    def notice(params):
        assert params == {
            "message": "A1/7/true/",
            "nested": ["test", {"stage": "verified"}],
        }
        return {"status": "acknowledged"}

    AI(bonds).set_provider(ChatFixture())
    engine = create_workflow_engine(
        {"triggers": {"event": trigger}, "actions": {"notice": notice}}, bonds=bonds
    )
    run = await engine.execute(
        {
            "trigger": "event",
            "triggerInput": {"ticket": "A1", "url": endpoint},
            "steps": [
                {"type": "condition", "expression": "$.accepted && $.score >= 7"},
                {
                    "type": "action",
                    "action": "notice",
                    "params": {
                        "message": "${$.ticket}/${$.score}/${$.accepted}/${$.absent}",
                        "nested": ["${$.region}", {"stage": "verified"}],
                    },
                    "output": "notice",
                },
                {"type": "delay", "ms": 0},
                {
                    "type": "http",
                    "method": "POST",
                    "url": "${$.url}/cases/${$.ticket}",
                    "params": {"region": "${$.region}"},
                    "headers": {"X-Workflow-Id": "${$.ticket}"},
                    "body": {"note": "${$.notice.status}"},
                    "output": "remote.case",
                },
                {
                    "type": "ai_prompt",
                    "prompt": "Read the case status ${$.remote.case.data.result}.",
                    "output": "summary",
                },
                {"type": "condition", "expression": "$.score > 100"},
                {"type": "action", "action": "unreachable"},
            ],
        }
    )
    assert run["ok"] and [entry["outcome"] for entry in run["trace"]] == [
        "executed"
    ] * 5 + ["skipped"]
    assert run["context"]["summary"] == "Status recorded."
    assert run["context"]["remote"]["case"]["status"] == 201
    assert "request" not in run["context"]["remote"]["case"]
    assert calls == [("/cases/A1?region=test", "A1", {"note": "acknowledged"})]
    assert prompts == [
        {"messages": [{"role": "user", "content": "Read the case status confirmed."}]}
    ]


async def test_workflow_failures_and_application_evaluator(workflow_receiver):
    endpoint, _ = workflow_receiver
    engine = create_workflow_engine(
        {"triggers": {"start": lambda _: {}}, "actions": {}}
    )
    failed = await engine.execute({"trigger": "absent", "steps": []})
    assert not failed["ok"] and failed["trace"][0]["index"] == -1
    for step, message in (
        ({"type": "action", "action": "absent"}, "Unknown action"),
        ({"type": "http", "url": endpoint}, "404"),
        (
            {"type": "ai_prompt", "prompt": "summary", "output": "summary"},
            "No AI provider",
        ),
        ({"type": "unsupported"}, "Unsupported step type"),
    ):
        run = await engine.execute(
            {"trigger": "start", "steps": [step, {"type": "delay", "ms": 0}]}
        )
        assert not run["ok"] and len(run["trace"]) == 1
        assert message in run["trace"][0]["error"]
    registered = create_workflow_engine(
        {
            "triggers": {"start": lambda _: {"approved": True}},
            "actions": {},
            "conditionEvaluator": lambda expression, context: (
                expression == "approval" and context["approved"] is True
            ),
        }
    )
    run = await registered.execute(
        {"trigger": "start", "steps": [{"type": "condition", "expression": "approval"}]}
    )
    assert run["ok"] and run["trace"][0]["outcome"] == "executed"
    assert (
        await engine.execute(
            {
                "trigger": "start",
                "steps": [{"type": "condition", "expression": "$.count("}],
            }
        )
    )["trace"][0]["outcome"] == "skipped"


async def test_original_workflow_runs_match_python(
    workflow_receiver, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original workflow dependencies are unavailable")
    endpoint, calls = workflow_receiver
    definitions = [
        {
            "trigger": "start",
            "triggerInput": {
                "endpoint": endpoint,
                "ticket": "A1",
                "initial": "replace",
            },
            "steps": [
                {
                    "type": "condition",
                    "expression": "$.rows[1].score >= 7 && $.accepted",
                },
                {"type": "delay", "ms": 1},
                {
                    "type": "action",
                    "action": "notify",
                    "output": "initial.notice",
                    "params": {
                        "link": "${$.ticket}/${$.rows.1.score}/${$.missing}",
                        "regions": ["${$.region}"],
                    },
                },
                {
                    "type": "http",
                    "method": "POST",
                    "url": "${$.endpoint}/cases/${$.ticket}",
                    "params": {"region": "${$.region}"},
                    "headers": {"X-Workflow-Id": "${$.ticket}"},
                    "body": {"notice": "${$.initial.notice.message}"},
                    "output": "remote",
                },
                {
                    "type": "ai_prompt",
                    "prompt": "Summarize ${$.remote.data.result}",
                    "output": "summary",
                },
                {"type": "condition", "expression": "$.summary == 'Recorded case.'"},
                {"type": "condition", "expression": "$.score == 'missing'"},
                {"type": "action", "action": "unreachable"},
            ],
        },
        {"trigger": "unknown", "steps": []},
        {"trigger": "broken", "triggerInput": {"request": "R"}, "steps": []},
        {"trigger": "start", "steps": [{"type": "action", "action": "unknown"}]},
        {"trigger": "start", "steps": [{"type": "action", "action": "broken"}]},
        {"trigger": "start", "steps": [{"type": "http", "url": endpoint + "/missing"}]},
        {"trigger": "start", "steps": [{"type": "condition", "expression": "$.rows("}]},
        {"trigger": "start", "steps": [{"type": "unsupported"}]},
        {
            "trigger": "start",
            "steps": [
                {
                    "type": "condition",
                    "expression": "$.rows.map(row => row.score).reduce((a,b) => a+b) === 12",
                }
            ],
        },
        {
            "trigger": "start",
            "steps": [{"type": "condition", "expression": "($.revision = 4) === 4"}],
        },
        {
            "trigger": "start",
            "steps": [{"type": "condition", "expression": "JSON.parse('invalid')"}],
        },
        {
            "trigger": "start",
            "steps": [{"type": "condition", "expression": "registered evaluator"}],
        },
    ]
    original = await run_original_provider(
        "ai/workflow-engine",
        """
        const {setProvider} = await import('@molecule/api-ai');
        const prompts = [];
        setProvider({name: 'fixture', async *chat(input) {
          prompts.push(input);
          yield {type: 'text', content: 'Recorded '};
          yield {type: 'keep_alive'};
          yield {type: 'text', content: 'case.'};
        }});
        function fail() { throw new Error('Workflow callback rejected the request'); }
        const callbacks = {
          triggers: {
            async start() { return {rows: [{score: 5}, {score: 7}], accepted: true, region: 'test'}; },
            broken: fail,
          },
          actions: {
            notify(params) { return {message: 'confirmed', input: params}; },
            broken: fail,
          },
        };
        const engine = provider.createWorkflowEngine(callbacks);
        const fullExpressions = provider.createWorkflowEngine({...callbacks, allowUnsafeConditionEval: true});
        const custom = provider.createWorkflowEngine({...callbacks, allowUnsafeConditionEval: true,
          conditionEvaluator: (source, ctx) => source === 'registered evaluator' && ctx.accepted});
        const runs = [];
        for (const [index, definition] of data.entries()) {
          const implementation = index < 8 ? engine : index < 11 ? fullExpressions : custom;
          runs.push(await implementation.execute(definition));
        }
        console.log(JSON.stringify({runs, prompts}));
        """,
        definitions,
        fixtures=[fixture],
    )
    assert calls == [("/cases/A1?region=test", "A1", {"notice": "confirmed"})]
    calls.clear()
    bonds = BondRegistry()
    prompts = []

    class ChatFixture:
        name = "fixture"

        async def chat(self, request):
            prompts.append(request)
            yield {"type": "text", "content": "Recorded "}
            yield {"type": "keep_alive"}
            yield {"type": "text", "content": "case."}

    def fail(_):
        raise ValueError("Workflow callback rejected the request")

    async def start(_):
        return {
            "rows": [{"score": 5}, {"score": 7}],
            "accepted": True,
            "region": "test",
        }

    AI(bonds).set_provider(ChatFixture())
    callbacks = {
        "triggers": {"start": start, "broken": fail},
        "actions": {
            "notify": lambda params: {"message": "confirmed", "input": params},
            "broken": fail,
        },
    }
    default = create_workflow_engine(callbacks, bonds=bonds)
    full_expressions = create_workflow_engine(
        {**callbacks, "allowUnsafeConditionEval": True}, bonds=bonds
    )
    custom = create_workflow_engine(
        {
            **callbacks,
            "allowUnsafeConditionEval": True,
            "conditionEvaluator": lambda source, ctx: (
                source == "registered evaluator" and ctx["accepted"]
            ),
        },
        bonds=bonds,
    )
    runs = [
        await (
            default if index < 8 else full_expressions if index < 11 else custom
        ).execute(definition)
        for index, definition in enumerate(definitions)
    ]
    assert calls == [("/cases/A1?region=test", "A1", {"notice": "confirmed"})]
    assert prompts == original["prompts"]
    for result, native in zip(runs, original["runs"], strict=True):
        assert result == native


def test_legacy_ecmascript_contains_host_and_time():
    assert unsafe_evaluate_condition("Math.max(...$.values) === 5", {"values": [2, 5]})
    assert unsafe_evaluate_condition(
        "typeof process === 'undefined' && typeof fetch === 'undefined'", {}
    )
    assert not unsafe_evaluate_condition("(() => { while (true) {} })()", {})


async def test_legacy_condition_host_boundary_against_original(run_original_provider):
    cases = [
        "Math.max(3, 5) === 5",
        "typeof process === 'object'",
        "typeof fetch === 'function'",
    ]
    original = await run_original_provider(
        "ai/workflow-engine",
        "console.log(JSON.stringify(data.map(expression => provider.unsafeEvaluateCondition(expression, {}))));",
        cases,
        entry="safe-evaluator",
    )
    assert original == [True, True, True]
    assert [unsafe_evaluate_condition(expression, {}) for expression in cases] == [
        True,
        False,
        False,
    ]
