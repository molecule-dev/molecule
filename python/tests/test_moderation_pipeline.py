"""Verify classifier failures, policy outcomes, and persisted moderation audits."""

import json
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
            yield {"type": "text", "content": '{"scores":{"spam":"nonsense"}}'}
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
