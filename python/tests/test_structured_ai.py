"""Verify structured model outputs for extraction, email drafts, and quizzes."""

import json

import pytest

from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.document_extraction import DocumentExtraction, missing_required_fields
from molecule_api.email_composer import EmailComposer
from molecule_api.quiz_generation import QuizGeneration
from molecule_api.structured_chat import parse_chat_json


class ChatFixture:
    name = "structured-fixture"

    def __init__(self, responses):
        self.responses = iter(responses)
        self.requests = []

    async def chat(self, request):
        self.requests.append(request)
        response = next(self.responses)
        if response is None:
            yield {"type": "error", "message": "Private fixture detail"}
        else:
            yield {"type": "text", "content": response[:13]}
            yield {"type": "keep_alive"}
            yield {"type": "text", "content": response[13:]}
            yield {"type": "done", "usage": {"inputTokens": 7, "outputTokens": 2}}


def _with_model(*responses):
    bonds = BondRegistry()
    model = ChatFixture(responses)
    AI(bonds).set_provider(model)
    return bonds, model


def test_structured_json_accepts_fences_and_wrappers():
    assert parse_chat_json('Result: {"ready":true}\nDone') == {"ready": True}
    assert parse_chat_json(
        'Preface\n```JSON\n[{"field": "[nested]"}]\n```\nFooter'
    ) == [{"field": "[nested]"}]
    assert parse_chat_json('```json\n{"value":NaN}\n```') is None
    assert parse_chat_json("result without a data object") is None


async def test_extract_fields_and_required_nulls():
    data = {"amount": 0, "paid": False, "contact": None, "items": []}
    parseable = {
        "data": data,
        "confidence": {"amount": 0.9, "paid": 1, "contact": -1},
        "reasoning": "Received with invoice",
    }
    bonds, model = _with_model(
        f"Found this:\n```json\n{json.dumps(parseable)}\n```", '{"data":[]}', None
    )
    extraction = DocumentExtraction(bonds)
    fields = [
        {
            "name": "amount",
            "type": "number",
            "description": "Total due",
            "required": True,
        },
        {
            "name": "paid",
            "type": "boolean",
            "description": "Paid status",
            "required": True,
        },
        {
            "name": "contact",
            "type": "string",
            "description": "Customer",
            "required": True,
        },
        {
            "name": "number",
            "type": "string",
            "description": "Invoice identifier",
            "required": True,
        },
        {"name": "notes", "type": "string", "description": "Optional notes"},
    ]
    result = await extraction.extract_fields(
        {
            "text": "Invoice details",
            "fields": fields,
            "context": "PDF invoice",
            "model": "extractor",
            "temperature": 0.25,
        }
    )
    assert result == {
        "data": data,
        "confidence": {"amount": 0.9, "paid": 1},
        "reasoning": "Received with invoice",
    }
    assert missing_required_fields(result, fields) == ["contact", "number"]
    request = model.requests[0]
    prompt = request["messages"][0]["content"]
    assert request["model"] == "extractor" and request["temperature"] == 0.25
    assert "Document context: PDF invoice" in prompt
    assert '- "amount" (number) (REQUIRED): Total due' in prompt
    assert '- "notes" (string): Optional notes' in prompt and prompt.endswith(
        "Invoice details"
    )
    expected = {"data": {}, "reasoning": "AI returned malformed JSON"}
    for _ in range(2):
        assert (
            await extraction.extract_fields({"text": "no result", "fields": fields})
            == expected
        )
    assert model.requests[-1]["temperature"] == 0


async def test_email_reply_presets_fallback_and_app_scoping():
    reply = {
        "subject": "Re: Review",
        "body": "Thanks.\nWe can revise it.",
        "reasoning": "Responded to the question",
    }
    first, model = _with_model(
        f"Here is your draft: {json.dumps(reply)}", "Draft in plain text", None
    )
    composer = EmailComposer(first)
    result = await composer.compose_email(
        {
            "brief": "Confirm a revision",
            "tone": "friendly",
            "length": "short",
            "audience": "reviewers",
            "senderName": "Pat",
            "model": "draft-model",
            "inReplyTo": {
                "from": "Colleague",
                "subject": "Review",
                "body": "Can we revise this?",
            },
        }
    )
    assert result == reply
    request = model.requests[0]
    assert request["model"] == "draft-model" and request["temperature"] == 0.4
    prompt = request["messages"][0]["content"]
    for expected in (
        "on behalf of Pat",
        "Audience: reviewers",
        "Tone: friendly — warm",
        "Length: short — 3–5 sentences",
        "From: Colleague\nSubject: Review\nCan we revise this?",
    ):
        assert expected in prompt
    assert await composer.compose_email({"brief": "Plain"}) == {
        "subject": "(draft failed)",
        "body": "Draft in plain text",
        "reasoning": "malformed JSON",
    }
    assert await composer.compose_email({"brief": "Retry"}) == {
        "subject": "(draft failed)",
        "body": "",
        "reasoning": "malformed JSON",
    }
    with pytest.raises(LookupError, match="not configured"):
        await EmailComposer(BondRegistry()).compose_email({"brief": "Other workspace"})


async def test_custom_quiz_generation_and_grading_rounding():
    quiz = {
        "source_summary": "Instructions for making a draft",
        "questions": [
            {
                "id": "q1",
                "type": "multiple_choice",
                "prompt": "Find drafts",
                "answer": "Draft menu",
                "options": ["Draft menu", "Archive"],
                "explanation": "In the sidebar",
                "difficulty": "easy",
            },
            {
                "id": "q2",
                "type": "short_answer",
                "prompt": "Open drafts",
                "answer": "Click Drafts",
            },
        ],
    }
    responses = [
        {"question_id": "q1", "submitted": "Draft menu", "correct": True, "score": 1.0},
        {
            "question_id": "q2",
            "submitted": "Drafts",
            "correct": False,
            "score": 0.425,
            "feedback": "Name the action as well",
        },
    ]
    bonds, model = _with_model(
        f"```json\n{json.dumps(quiz)}\n```",
        "Model returned no quiz",
        f"Scores\n{json.dumps(responses)}",
        "Grade unavailable",
    )
    service = QuizGeneration(bonds)
    generated = await service.generate_quiz(
        {
            "source": "Use the Draft menu.",
            "questionCount": 2,
            "difficulty": "easy",
            "types": ["multiple_choice", "short_answer"],
            "model": "quiz-model",
        }
    )
    assert generated == quiz
    request = model.requests[0]
    assert request["model"] == "quiz-model" and request["temperature"] == 0.3
    prompt = request["messages"][0]["content"]
    assert (
        "- 2 questions" in prompt
        and "- Difficulty: easy" in prompt
        and prompt.endswith("Use the Draft menu.")
    )
    assert await service.generate_quiz({"source": "Unavailable"}) == {"questions": []}
    submitted = [
        {"question_id": item["question_id"], "submitted": item["submitted"]}
        for item in responses
    ]
    assert await service.grade_responses({"quiz": quiz, "responses": submitted}) == {
        "responses": responses,
        "total": 2,
        "earned": 1.43,
        "percentage": 71,
    }
    question_prompt = model.requests[-1]["messages"][0]["content"]
    answer_key = question_prompt.split("Answer key:\n", 1)[1].split(
        "\n\nStudent responses:", 1
    )[0]
    assert json.loads(answer_key)[0] == {
        "id": "q1",
        "type": "multiple_choice",
        "prompt": "Find drafts",
        "answer": "Draft menu",
        "options": ["Draft menu", "Archive"],
    }
    assert await service.grade_responses(
        {"quiz": {"questions": []}, "responses": []}
    ) == {"responses": [], "total": 0, "earned": 0, "percentage": 0}
