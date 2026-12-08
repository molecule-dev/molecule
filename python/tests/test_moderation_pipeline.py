"""Verify classifier failures, policy outcomes, and persisted moderation audits."""

import json
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore
from molecule_api.moderation_pipeline import ModerationPipeline, apply_policy
from molecule_api.server import create_app


class ClassifierFixture:
    name = "classifier"

    async def chat(self, request):
        assert request["temperature"] == 0
        marker = request["messages"][0]["content"].rsplit("\nContent:\n", 1)[1]
        if marker == "failure event":
            yield {"type": "text", "content": '{"scores":{}}'}
            yield {"type": "error", "message": "private fixture detail"}
        elif marker == "provider timeout":
            raise TimeoutError("private fixture detail")
        elif marker == "invalid scores":
            yield {"type": "text", "content": '{"scores":{"unexpected":0.3}}'}
        elif marker == "invalid output":
            yield {"type": "text", "content": "The result is safe!"}
        elif marker == "acceptable":
            yield {
                "type": "text",
                "content": '{"scores":{"spam":-0.1},"reasoning":"Ordinary text"}',
            }
        else:
            yield {
                "type": "text",
                "content": 'Assessment:\n```json\n{"scores":{"spam":"1.4","pii":0.7},',
            }
            yield {"type": "text", "content": '"reasoning":"Flag for review"}\n```'}


def test_policy_uses_margin_threshold_ties_and_default():
    policy = {
        "thresholds": {"spam": 0.25, "pii": 0.5},
        "action": "redact",
        "defaultAction": "block",
    }
    scores = [{"category": "spam", "score": 0.5}, {"category": "pii", "score": 0.75}]
    expected = {
        "action": "redact",
        "scores": scores,
        "reasoning": "Test",
        "matched_category": "spam",
        "flagged": True,
    }
    assert apply_policy(scores, "Test", policy) == expected
    assert apply_policy(scores[1:], "Test", policy)["matched_category"] == "pii"
    assert apply_policy([{"category": "spam", "score": 0.25}], "Test", policy)[
        "flagged"
    ]
    assert (
        apply_policy([{"category": "spam", "score": 0.1}], "Test", policy)["action"]
        == "block"
    )


@pytest.mark.parametrize(
    "content", ["failure event", "provider timeout", "invalid scores", "invalid output"]
)
async def test_failure_routes_to_policy_and_omits_upstream_text(
    content, caplog, monkeypatch
):
    bonds = BondRegistry()
    AI(bonds).set_provider(ClassifierFixture())
    moderation = ModerationPipeline(bonds)
    result = await moderation.classify(content)
    assert result["scores"] == [] and "error" in result
    for action in ("flag", "block", "allow"):
        decision = await moderation.moderate(
            {
                "content": content,
                "audit": False,
                "policy": {"thresholds": {}, "action": "redact", "onError": action},
            }
        )
        assert (
            decision["action"] == action
            and decision["errored"]
            and decision["flagged"] == (action != "allow")
        )
    monkeypatch.setenv("MODERATION_ON_ERROR", "BLOCK")
    result = await moderation.moderate(
        {
            "content": content,
            "audit": False,
            "policy": {"thresholds": {}, "action": "redact"},
        }
    )
    assert result["action"] == "block"
    monkeypatch.setenv("MODERATION_ON_ERROR", "unsupported")
    result = await moderation.moderate(
        {
            "content": content,
            "audit": False,
            "policy": {"thresholds": {}, "action": "redact"},
        }
    )
    assert result["action"] == "flag"
    assert (
        "private fixture detail" not in caplog.text
        and "Moderation classifier failed" in caplog.text
    )


async def test_moderation_audits_on_application_database(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    AI(bonds).set_provider(ClassifierFixture())
    pipeline = ModerationPipeline()
    bonds.bond("ai-moderation-pipeline", pipeline)
    app = create_app(bonds)
    store = DataStore(resource_database)
    owner = str(uuid4())
    source = "x" * 498 + "🙂" + " tail"
    async with app.router.lifespan_context(app):
        decision = await pipeline.moderate(
            {
                "content": source,
                "ownerId": owner,
                "resource": {"type": "comment", "id": "post/1"},
            }
        )
        assert decision == {
            "action": "flag",
            "scores": [
                {"category": "spam", "score": 1},
                {"category": "pii", "score": 0.7},
            ],
            "reasoning": "Flag for review",
            "matched_category": "spam",
            "flagged": True,
        }
        row = (await store.find_many("moderation_audit_log"))[0]
        assert (
            str(row["owner_id"]) == owner
            and row["resource_type"] == "comment"
            and row["resource_id"] == "post/1"
        )
        assert row["decision"] == "flag" and row["content_excerpt"] == "x" * 498 + "🙂"
        rows = row["scores"]
        assert (json.loads(rows) if isinstance(rows, str) else rows) == decision[
            "scores"
        ]
        assert row["matched_category"] == "spam" and row["id"] and row["created_at"]
        allowed = await pipeline.moderate({"content": "acceptable", "audit": False})
        assert allowed["action"] == "allow" and not allowed["flagged"]
        assert await store.count("moderation_audit_log") == 1


async def test_missing_audit_database_does_not_change_decision(caplog):
    bonds = BondRegistry()
    AI(bonds).set_provider(ClassifierFixture())
    result = await ModerationPipeline(bonds).moderate({"content": "acceptable"})
    assert result["action"] == "allow"
    assert "Could not record the moderation audit row" in caplog.text



async def test_original_classifier_and_audit_contract(resource_database, monkeypatch):
    monkeypatch.delenv("MODERATION_ON_ERROR", raising=False)
    private = uuid4().hex
    owner = str(uuid4())
    cases = [
        {
            "options": {
                "content": "$& " + ("x" * 496) + "😀 and the rest",
                "ownerId": owner,
                "resource": {"type": "entry", "id": "fixture-audit"},
            },
            "parts": [
                'Response:\n```json\n{"scores":{"hate":"0.8","spam":"0x1",',
                '"pii":null,"safe":"bad_number","sexual":["0.3"]},"reasoning":"Flag"}\n```',
            ],
        },
        {
            "options": {
                "content": "Interrupted",
                "policy": {"thresholds": {}, "action": "redact", "onError": "block"},
                "audit": False,
            },
            "event": private,
        },
        {
            "options": {
                "content": "Failed",
                "policy": {"thresholds": {}, "action": "redact", "onError": "allow"},
                "audit": False,
            },
            "throws": private,
        },
        {
            "options": {"content": "Malformed", "audit": False},
            "parts": ['{"scores":[' + json.dumps(private) + "]}"],
        },
        {
            "options": {"content": "Unknown category", "audit": False},
            "parts": ['{"scores":{"other":1}}'],
        },
    ]
    run = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            import { registerHooks } from 'node:module';
            import { pathToFileURL } from 'node:url';
            const { cases, privateValue } = JSON.parse(readFileSync(0, 'utf8'));
            const root = pathToFileURL(process.cwd() + '/');
            const modules = new Map([
              ['@molecule/api-ai', 'core/ai'],
              ['@molecule/api-bond', 'infrastructure/bond'],
              ['@molecule/api-i18n', 'core/i18n'],
              ['@molecule/api-database', 'core/database'],
              ['@molecule/api-logger', 'core/logger'],
            ]);
            registerHooks({
              resolve(name, context, next) {
                const pkg = modules.get(name);
                if (pkg) return next(new URL('packages/api/' + pkg + '/src/index.ts', root).href, context);
                if (name.startsWith('.') && name.endsWith('.js') &&
                    context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
                return next(name, context);
              },
            });
            const { setProvider } = await import('@molecule/api-ai');
            const { setStore } = await import('@molecule/api-database');
            const { setLogger } = await import('@molecule/api-logger');
            const { moderate } = await import('./packages/api/ai/moderation-pipeline/src/pipeline.ts');
            const requests = [], audits = [], decisions = [], logs = [];
            setStore({async create(table, row) { audits.push({table, row}); }});
            setLogger({error(...event) { logs.push(event); }});
            let current;
            setProvider({name: 'classifier', async *chat(request) {
              requests.push(request);
              if (current.throws) throw new Error(current.throws);
              if (current.event) {
                yield {type: 'error', message: current.event};
                return;
              }
              for (const content of current.parts) yield {type: 'text', content};
            }});
            for (current of cases) decisions.push(await moderate(current.options));
            const result = JSON.stringify({requests, audits, decisions, failures: logs.length});
            if (result.includes(privateValue) || JSON.stringify(logs).includes(privateValue)) {
              throw new Error('Moderation exposed private provider output');
            }
            console.log(result);
            """,
        ],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps({"cases": cases, "privateValue": private}),
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    reference = json.loads(run.stdout)
    requests = []

    class Provider:
        name = "classifier"

        async def chat(self, request):
            case = cases[len(requests)]
            requests.append(request)
            if "throws" in case:
                raise RuntimeError(case["throws"])
            if "event" in case:
                yield {"type": "error", "message": case["event"]}
                return
            for content in case["parts"]:
                yield {"type": "text", "content": content}

    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    AI(bonds).set_provider(Provider())
    pipeline = ModerationPipeline(bonds)
    bonds.bond("ai-moderation-pipeline", pipeline)
    app = create_app(bonds)
    async with app.router.lifespan_context(app):
        decisions = [await pipeline.moderate(case["options"]) for case in cases]
        audits = await DataStore(resource_database).find_many("moderation_audit_log")
    assert requests == reference["requests"]
    assert decisions == reference["decisions"]
    assert reference["failures"] == 4
    assert decisions[0]["matched_category"] == "hate"
    assert {item["category"]: item["score"] for item in decisions[0]["scores"]}["spam"] == 1
    assert len(audits) == len(reference["audits"]) == 1
    reference_audit = reference["audits"][0]
    assert reference_audit["table"] == "moderation_audit_log"
    expected = reference_audit["row"]
    actual = {key: audits[0][key] for key in expected}
    actual["owner_id"] = str(actual["owner_id"])
    if isinstance(actual["scores"], str):
        actual["scores"] = json.loads(actual["scores"])
    assert actual == expected
    assert actual["content_excerpt"] == cases[0]["options"]["content"][:499]
