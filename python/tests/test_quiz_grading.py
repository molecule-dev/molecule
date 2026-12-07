"""Exercise quiz behavior and compare the public TypeScript package when installed."""

import json
import os
import random
import subprocess
from pathlib import Path

import pytest
from pydantic import ValidationError

from molecule_api.quiz_grading import (
    compute_speed_factor,
    edit_distance,
    fuzzy_match_options_schema,
    grade_answer,
    grade_options_schema,
    grade_result_schema,
    normalize_text,
    question_schema,
)

CASES = [
    (
        {
            "kind": "multi-choice",
            "payload": {
                "correctIndices": [1, 2, 3],
                "optionCount": 8,
                "allowPartial": True,
            },
            "points": 30,
            "timeLimitMs": 4000,
        },
        [1, 2, 2, 6, -1, 9, 1.01, True],
        {"elapsedMs": 2000},
        (False, 17.5, "partial"),
    ),
    (
        {"kind": "multi-choice", "payload": {"correctIndices": [1], "optionCount": 3}},
        [1.0],
        {},
        (True, 1, "correct"),
    ),
    (
        {"kind": "true-false", "payload": {"correct": True}},
        1,
        {},
        (False, 0, "incorrect"),
    ),
    (
        {"kind": "true-false", "payload": {"correct": True}, "points": 0},
        True,
        {},
        (True, 0, "correct"),
    ),
    (
        {
            "kind": "type-answer",
            "payload": {
                "acceptedAnswers": ["Crème brûlée"],
                "match": {"maxEditDistance": 1},
            },
        },
        "\ufeff CREME\nBRULEE\u00a0",
        {},
        (True, 1, "correct"),
    ),
    (
        {
            "kind": "type-answer",
            "payload": {"acceptedAnswers": ["A🏄"], "match": {"maxEditDistance": 1}},
        },
        "A",
        {},
        (False, 0, "incorrect"),
    ),
    (
        {
            "kind": "type-answer",
            "payload": {"acceptedAnswers": ["A🏄"], "match": {"maxEditDistance": 2}},
        },
        "A",
        {},
        (True, 1, "correct.fuzzy"),
    ),
    (
        {
            "kind": "fill-blank",
            "payload": {
                "blanks": [{"acceptedAnswers": ["draft"]}, {"acceptedAnswers": [""]}]
            },
            "points": 4,
        },
        ["DRAFT"],
        {},
        (False, 2, "partial"),
    ),
    (
        {"kind": "numeric", "payload": {"correct": 8, "tolerance": 0.25}},
        8.25,
        {},
        (True, 1, "correct"),
    ),
    (
        {"kind": "numeric", "payload": {"correct": 8, "tolerance": 0.25}},
        8.26,
        {},
        (False, 0, "numeric.outOfTolerance"),
    ),
    (
        {"kind": "numeric", "payload": {"correct": 8}},
        "8",
        {},
        (False, 0, "numeric.invalid"),
    ),
    (
        {
            "kind": "matching",
            "payload": {
                "pairs": {"capital": "Tallinn", "port": "Muuga"},
                "allowPartial": False,
            },
        },
        {"capital": "Tallinn"},
        {},
        (False, 0, "incorrect"),
    ),
    (
        {"kind": "matching", "payload": {"pairs": {}}, "timeLimitMs": 1000},
        {},
        {"elapsedMs": 0, "speedBonusMaxFactor": 1.5},
        (True, 2.5, "correct"),
    ),
]


@pytest.mark.parametrize("question,answer,options,expected", CASES)
def test_quiz_contract(question, answer, options, expected):
    result = grade_result_schema.validate_python(
        grade_answer(
            question_schema.validate_python(question),
            answer,
            grade_options_schema.validate_python(options),
        )
    )
    correct, points, explanation = expected
    assert result["is_correct"] is correct and result["explanation"] == explanation
    assert result["points_earned"] == pytest.approx(points)


def test_quiz_schema_and_normalization_edges():
    for question, key, value in [
        ({"kind": "true-false", "payload": {"correct": True}}, "unknown", True),
        ({"kind": "true-false", "payload": {"correct": True}}, "points", None),
        (
            {
                "kind": "multi-choice",
                "payload": {"correctIndices": [1], "optionCount": True},
            },
            "points",
            1,
        ),
        ({"kind": "numeric", "payload": {"correct": float("inf")}}, "points", 1),
    ]:
        with pytest.raises(ValidationError):
            question_schema.validate_python({**question, key: value})
    with pytest.raises(ValidationError):
        fuzzy_match_options_schema.validate_python(
            {"caseInsensitive": True, "unknown": 1}
        )
    assert normalize_text("\x85 A\u2003É \ufeff") == "\x85 a e"
    assert (
        normalize_text(
            "  É  ",
            {
                "trim": False,
                "caseInsensitive": False,
                "collapseWhitespace": False,
                "accentFold": False,
            },
        )
        == "  É  "
    )
    assert edit_distance("🏄", "") == 2
    assert edit_distance("🏄", "🏃") == 1
    assert compute_speed_factor(-50, 100, 0.5) == 1.5
    assert compute_speed_factor(150, 100, 0.5) == 1
    assert compute_speed_factor(float("inf"), 100, 0.5) == 1


def test_quiz_matches_published_typescript():
    oracle = os.environ.get("MOLECULE_TEST_QUIZ_JS_DIR")
    if not oracle:
        pytest.skip(
            "Set MOLECULE_TEST_QUIZ_JS_DIR to a directory with @molecule/api-quiz-grading@1.0.4"
        )
    cases = [[question, answer, options] for question, answer, options, _ in CASES]
    rng = random.Random(4102)
    for _ in range(100):
        count = rng.randrange(1, 12)
        cases.append(
            [
                {
                    "kind": "multi-choice",
                    "payload": {
                        "correctIndices": [
                            rng.randrange(count)
                            for _ in range(rng.randrange(count + 1))
                        ],
                        "optionCount": count,
                        "allowPartial": rng.choice([True, False]),
                    },
                    "points": rng.randrange(50),
                    "timeLimitMs": 100,
                },
                [rng.randrange(-2, count + 2) for _ in range(rng.randrange(count + 1))],
                {"elapsedMs": rng.randrange(150), "speedBonusMaxFactor": rng.random()},
            ]
        )
    text = [
        "\ufeff Crème\r\nBRÛLÉE\u200a",
        "\u0085É\v A",
        "A🏄",
        "İΣ",
        "Ὀδυσσεύς",
        "a\u1ab0",
    ]
    inputs = {
        "questions": cases,
        "normalize": [
            [value, {"trim": trim, "accentFold": fold}]
            for value in text
            for trim in (True, False)
            for fold in (True, False)
        ],
        "distance": [[left, right] for left in text for right in text],
    }
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
import { gradeAnswer, questionSchema, normalizeText, editDistance } from '@molecule/api-quiz-grading';
const cases = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({
  questions: cases.questions.map(([question, answer, options]) => gradeAnswer(questionSchema.parse(question), answer, options)),
  normalize: cases.normalize.map(([value, options]) => normalizeText(value, options)),
  distance: cases.distance.map(([left, right]) => editDistance(left, right)),
}));
""",
        ],
        cwd=Path(oracle),
        input=json.dumps(inputs),
        text=True,
        capture_output=True,
        check=True,
    )
    expected = json.loads(result.stdout)
    assert [
        grade_answer(question_schema.validate_python(question), answer, options)
        for question, answer, options in cases
    ] == expected["questions"]
    assert [
        normalize_text(value, options) for value, options in inputs["normalize"]
    ] == expected["normalize"]
    assert [
        edit_distance(left, right) for left, right in inputs["distance"]
    ] == expected["distance"]
