"""Verify safe condition semantics and workflow execution through app bonds."""

import json
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest

from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.workflow_conditions import safe_evaluate_condition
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
