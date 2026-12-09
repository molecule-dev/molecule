"""Generate structured quizzes and grade responses through an app's AI bond."""

import json
from collections.abc import Sequence
from math import floor
from typing import Literal, NotRequired, TypedDict, cast

from molecule_api.bond import BondRegistry
from molecule_api.structured_chat import parse_chat_json, prompt_text

type QuestionType = Literal[
    "multiple_choice", "true_false", "short_answer", "fill_in_the_blank"
]
type Difficulty = Literal["easy", "medium", "hard"]


class Question(TypedDict):
    id: str
    type: QuestionType
    prompt: str
    options: NotRequired[list[str]]
    answer: str
    explanation: NotRequired[str]
    difficulty: NotRequired[Difficulty]


class Quiz(TypedDict):
    questions: list[Question]
    source_summary: NotRequired[str]


class SubmittedResponse(TypedDict):
    question_id: str
    submitted: str


class GradedResponse(SubmittedResponse):
    correct: bool
    score: float
    feedback: NotRequired[str]


class GradeResult(TypedDict):
    responses: list[GradedResponse]
    total: int
    earned: float
    percentage: int


class GenerateQuizOptions(TypedDict):
    source: str
    questionCount: NotRequired[int]
    types: NotRequired[Sequence[QuestionType]]
    difficulty: NotRequired[Difficulty]
    model: NotRequired[str]


class GradeResponsesOptions(TypedDict):
    quiz: Quiz
    responses: Sequence[SubmittedResponse]
    model: NotRequired[str]


_TYPES = ("multiple_choice", "true_false", "short_answer", "fill_in_the_blank")
_DIFFICULTY = ("easy", "medium", "hard")

_GENERATE = """Generate a quiz from the following source material.

Requirements:
- {{COUNT}} questions
- Question types: {{TYPES}}
- Difficulty: {{DIFFICULTY}}
- Each question must be answerable from the source

Return ONLY a JSON object:
{
  "source_summary": "1-2 sentence summary of the material",
  "questions": [
    {
      "id": "q1",
      "type": "multiple_choice",
      "prompt": "...",
      "options": ["A", "B", "C", "D"],
      "answer": "B",
      "explanation": "...",
      "difficulty": "medium"
    }
  ]
}

Source:
{{SOURCE}}"""

_GRADE = """Grade these student responses against the answer key.

For each response:
- "correct" — boolean
- "score" — 0..1 (partial credit for short_answer if substantively correct but not exact)
- "feedback" — 1-2 sentences explaining the grade

Return ONLY a JSON array:
[{"question_id": "q1", "submitted": "...", "correct": true, "score": 1.0, "feedback": "..."}]

Answer key:
{{ANSWER_KEY}}

Student responses:
{{RESPONSES}}"""


def _question(value: object) -> Question | None:
    if not isinstance(value, dict) or value.get("type") not in _TYPES:
        return None
    if not all(
        isinstance(value.get(field), str) for field in ("id", "prompt", "answer")
    ):
        return None
    question: Question = {
        "id": value["id"],
        "type": value["type"],
        "prompt": value["prompt"],
        "answer": value["answer"],
    }
    if isinstance(options := value.get("options"), list) and all(
        isinstance(option, str) for option in options
    ):
        question["options"] = options
    if (difficulty := value.get("difficulty")) in _DIFFICULTY:
        question["difficulty"] = cast(Difficulty, difficulty)
    if isinstance(explanation := value.get("explanation"), str):
        question["explanation"] = explanation
    return question


def _grade(value: object) -> GradedResponse | None:
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("question_id"), str)
        or not isinstance(value.get("submitted"), str)
        or not isinstance(value.get("correct"), bool)
    ):
        return None
    score = value.get("score", 0)
    if type(score) not in (float, int) or not 0 <= score <= 1:
        return None
    grade: GradedResponse = {
        "question_id": value["question_id"],
        "submitted": value["submitted"],
        "correct": value["correct"],
        "score": score,
    }
    if isinstance(feedback := value.get("feedback"), str):
        grade["feedback"] = feedback
    return grade


class QuizGeneration:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    async def generate_quiz(self, options: GenerateQuizOptions) -> Quiz:
        prompt = (
            _GENERATE.replace("{{COUNT}}", str(options.get("questionCount", 5)), 1)
            .replace(
                "{{TYPES}}",
                ", ".join(options.get("types", ("multiple_choice", "short_answer"))),
                1,
            )
            .replace("{{DIFFICULTY}}", options.get("difficulty", "medium"), 1)
            .replace("{{SOURCE}}", options["source"], 1)
        )
        parsed = parse_chat_json(
            await prompt_text(self._bonds, prompt, options.get("model"), 0.3)
        )
        if not isinstance(parsed, dict) or not isinstance(
            questions := parsed.get("questions"), list
        ):
            return {"questions": []}
        quiz: Quiz = {
            "questions": [
                question
                for item in questions
                if (question := _question(item)) is not None
            ]
        }
        if isinstance(summary := parsed.get("source_summary"), str):
            quiz["source_summary"] = summary
        return quiz

    async def grade_responses(self, options: GradeResponsesOptions) -> GradeResult:
        questions = options["quiz"]["questions"]
        fields = ("id", "type", "prompt", "answer", "options")
        answers = [
            {field: question[field] for field in fields if field in question}
            for question in map(dict, questions)
        ]
        prompt = _GRADE.replace(
            "{{ANSWER_KEY}}", json.dumps(answers, indent=2, ensure_ascii=False), 1
        ).replace(
            "{{RESPONSES}}",
            json.dumps(list(options["responses"]), indent=2, ensure_ascii=False),
            1,
        )
        parsed = parse_chat_json(
            await prompt_text(self._bonds, prompt, options.get("model"), 0.3)
        )
        responses = (
            [grade for value in parsed if (grade := _grade(value)) is not None]
            if isinstance(parsed, list)
            else []
        )
        total = len(questions)
        earned = sum(item["score"] for item in responses)
        return {
            "responses": responses,
            "total": total,
            "earned": floor(earned * 100 + 0.5) / 100,
            "percentage": floor(earned / total * 100 + 0.5) if total else 0,
        }
