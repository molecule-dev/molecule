"""Pure quiz graders, JSON validation, and optional elapsed-time bonuses."""

import re
from array import array
from collections.abc import Mapping, Sequence
from math import isfinite
from typing import Annotated, Literal, NotRequired, TypeGuard, cast
from unicodedata import normalize

from pydantic import BeforeValidator, ConfigDict, Field, TypeAdapter, with_config
from typing_extensions import TypedDict

_STRICT = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_WHITESPACE_RUN = re.compile(f"[{_WHITESPACE}]+")
_ACCENTS = re.compile(r"[\u0300-\u036f]")


def _integral_number(value: object) -> object:
    return int(value) if isinstance(value, float) and value.is_integer() else value


PositiveInt = Annotated[
    int, BeforeValidator(_integral_number), Field(gt=0, le=2**53 - 1)
]
NonnegativeInt = Annotated[
    int, BeforeValidator(_integral_number), Field(ge=0, le=2**53 - 1)
]
Nonnegative = Annotated[float, Field(ge=0)]
AcceptedAnswers = Annotated[list[str], Field(min_length=1)]


@with_config(_STRICT)
class TextMatchOptions(TypedDict, total=False):
    caseInsensitive: bool
    trim: bool
    collapseWhitespace: bool
    accentFold: bool


class FuzzyMatchOptions(TextMatchOptions, total=False):
    maxEditDistance: NonnegativeInt


@with_config(_STRICT)
class MultiChoicePayload(TypedDict):
    correctIndices: list[NonnegativeInt]
    optionCount: PositiveInt
    allowPartial: NotRequired[bool]


@with_config(_STRICT)
class TrueFalsePayload(TypedDict):
    correct: bool


@with_config(_STRICT)
class TypeAnswerPayload(TypedDict):
    acceptedAnswers: AcceptedAnswers
    match: NotRequired[FuzzyMatchOptions]


@with_config(_STRICT)
class Blank(TypedDict):
    acceptedAnswers: AcceptedAnswers


@with_config(_STRICT)
class FillBlankPayload(TypedDict):
    blanks: Annotated[list[Blank], Field(min_length=1)]
    match: NotRequired[TextMatchOptions]
    allowPartial: NotRequired[bool]


@with_config(_STRICT)
class NumericPayload(TypedDict):
    correct: float
    tolerance: NotRequired[Nonnegative]


@with_config(_STRICT)
class MatchingPayload(TypedDict):
    pairs: dict[str, str]
    allowPartial: NotRequired[bool]


@with_config(_STRICT)
class _QuestionFields(TypedDict, total=False):
    id: str
    points: Nonnegative
    timeLimitMs: Nonnegative


class _MultiChoice(_QuestionFields):
    kind: Literal["multi-choice"]
    payload: MultiChoicePayload


class _TrueFalse(_QuestionFields):
    kind: Literal["true-false"]
    payload: TrueFalsePayload


class _TypeAnswer(_QuestionFields):
    kind: Literal["type-answer"]
    payload: TypeAnswerPayload


class _FillBlank(_QuestionFields):
    kind: Literal["fill-blank"]
    payload: FillBlankPayload


class _Numeric(_QuestionFields):
    kind: Literal["numeric"]
    payload: NumericPayload


class _Matching(_QuestionFields):
    kind: Literal["matching"]
    payload: MatchingPayload


type Question = Annotated[
    _MultiChoice | _TrueFalse | _TypeAnswer | _FillBlank | _Numeric | _Matching,
    Field(discriminator="kind"),
]


@with_config(_STRICT)
class GradeOptions(TypedDict, total=False):
    elapsedMs: Nonnegative
    speedBonusMaxFactor: Nonnegative


@with_config(_STRICT)
class GradeResult(TypedDict):
    is_correct: bool
    points_earned: Nonnegative
    explanation: NotRequired[str]


class GradedAnswer(TypedDict):
    isCorrect: bool
    fraction: float
    explanation: str


text_match_options_schema = TypeAdapter(TextMatchOptions)
fuzzy_match_options_schema = TypeAdapter(FuzzyMatchOptions)
multi_choice_payload_schema = TypeAdapter(MultiChoicePayload)
true_false_payload_schema = TypeAdapter(TrueFalsePayload)
type_answer_payload_schema = TypeAdapter(TypeAnswerPayload)
fill_blank_payload_schema = TypeAdapter(FillBlankPayload)
numeric_payload_schema = TypeAdapter(NumericPayload)
matching_payload_schema = TypeAdapter(MatchingPayload)
question_schema = TypeAdapter(Question)
grade_options_schema = TypeAdapter(GradeOptions)
grade_result_schema = TypeAdapter(GradeResult)


def normalize_text(value: str, options: Mapping[str, object] | None = None) -> str:
    """Apply the same whitespace, case, and accent steps as the TypeScript grader."""
    flags = options or {}
    if flags.get("trim", True):
        value = value.strip(_WHITESPACE)
    if flags.get("collapseWhitespace", True):
        value = _WHITESPACE_RUN.sub(" ", value)
    if flags.get("caseInsensitive", True):
        value = value.lower()
    if flags.get("accentFold", True):
        value = _ACCENTS.sub("", normalize("NFD", value))
    return value


def edit_distance(a: str, b: str) -> int:
    """Compute Levenshtein distance in UTF-16 code units, as on Node.js."""
    if a == b:
        return 0
    left = array("H")
    right = array("H")
    left.frombytes(a.encode("utf-16-le", errors="surrogatepass"))
    right.frombytes(b.encode("utf-16-le", errors="surrogatepass"))
    if len(left) < len(right):
        left, right = right, left
    if not right:
        return len(left)
    previous = list(range(len(right) + 1))
    current = [0] * (len(right) + 1)
    for i, left_unit in enumerate(left, 1):
        current[0] = i
        for j, right_unit in enumerate(right, 1):
            current[j] = min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (left_unit != right_unit),
            )
        previous, current = current, previous
    return previous[-1]


def _result(fraction: float, explanation: str | None = None) -> GradedAnswer:
    correct = fraction == 1
    return {
        "isCorrect": correct,
        "fraction": fraction,
        "explanation": explanation
        or ("correct" if correct else "partial" if fraction else "incorrect"),
    }


def _number(value: object) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def grade_multi_choice(
    payload: MultiChoicePayload, answer: Sequence[object]
) -> GradedAnswer:
    correct = set(payload["correctIndices"])
    option_count = payload["optionCount"]
    selected = {
        int(index)
        for index in answer
        if _number(index) and 0 <= index < option_count and index == int(index)
    }
    if selected == correct:
        return _result(1)
    if not payload.get("allowPartial"):
        return _result(0)
    positive = len(selected & correct) / len(correct) if correct else 0
    negative = len(selected - correct) / max(option_count - len(correct), 1)
    return _result(max(0, positive - negative))


def grade_true_false(payload: TrueFalsePayload, answer: object) -> GradedAnswer:
    return _result(1 if answer is payload["correct"] else 0)


def grade_type_answer(payload: TypeAnswerPayload, answer: str | None) -> GradedAnswer:
    options = payload.get("match") or cast(FuzzyMatchOptions, {})
    submitted = normalize_text(answer or "", options)
    if not submitted:
        return _result(0)
    candidates = [
        normalize_text(candidate, options) for candidate in payload["acceptedAnswers"]
    ]
    if submitted in candidates:
        return _result(1)
    threshold = options.get("maxEditDistance", 0)
    if threshold > 0 and any(
        edit_distance(candidate, submitted) <= threshold for candidate in candidates
    ):
        return _result(1, "correct.fuzzy")
    return _result(0)


def _fraction(correct: int, total: int, allows_partial: bool) -> GradedAnswer:
    if correct == total:
        return _result(1)
    return _result(correct / total if allows_partial else 0)


def grade_fill_blank(
    payload: FillBlankPayload, answer: Sequence[str | None]
) -> GradedAnswer:
    options = payload.get("match")
    blanks = payload["blanks"]
    correct = 0
    for blank, entry in zip(blanks, answer, strict=False):
        submitted = normalize_text(entry or "", options)
        if submitted and any(
            normalize_text(candidate, options) == submitted
            for candidate in blank["acceptedAnswers"]
        ):
            correct += 1
    return _fraction(correct, len(blanks), payload.get("allowPartial", True))


def grade_numeric(payload: NumericPayload, answer: object) -> GradedAnswer:
    if not _number(answer) or not isfinite(answer):
        return _result(0, "numeric.invalid")
    if abs(answer - payload["correct"]) <= payload.get("tolerance", 0):
        return _result(1)
    return _result(0, "numeric.outOfTolerance")


def grade_matching(
    payload: MatchingPayload, answer: Mapping[str, str] | None
) -> GradedAnswer:
    pairs = payload["pairs"]
    submitted = answer or {}
    correct = sum(submitted.get(left) == right for left, right in pairs.items())
    return _fraction(correct, len(pairs), payload.get("allowPartial", True))


def compute_speed_factor(
    elapsed_ms: float | None, time_limit_ms: float | None, max_factor: float
) -> float:
    if (
        elapsed_ms is None
        or time_limit_ms is None
        or not isfinite(elapsed_ms)
        or not isfinite(time_limit_ms)
        or time_limit_ms <= 0
        or max_factor <= 0
    ):
        return 1
    return 1 + max_factor * max(0, 1 - max(0, elapsed_ms) / time_limit_ms)


def _grade(question: Question, answer: object) -> GradedAnswer:
    if question["kind"] == "multi-choice":
        return grade_multi_choice(question["payload"], cast(Sequence[object], answer))
    if question["kind"] == "true-false":
        return grade_true_false(question["payload"], answer)
    if question["kind"] == "type-answer":
        return grade_type_answer(question["payload"], cast(str | None, answer))
    if question["kind"] == "fill-blank":
        return grade_fill_blank(question["payload"], cast(Sequence[str | None], answer))
    if question["kind"] == "numeric":
        return grade_numeric(question["payload"], answer)
    if question["kind"] == "matching":
        return grade_matching(
            question["payload"], cast(Mapping[str, str] | None, answer)
        )
    raise ValueError(f"Unsupported question kind: {question['kind']}")


def grade_answer(
    question: Question, answer: object, options: GradeOptions | None = None
) -> GradeResult:
    """Grade a known question. Use question_schema on untrusted question data."""
    graded = _grade(question, answer)
    settings = options or cast(GradeOptions, {})
    factor = (
        compute_speed_factor(
            settings.get("elapsedMs"),
            question.get("timeLimitMs"),
            settings.get("speedBonusMaxFactor", 0.5),
        )
        if graded["fraction"] > 0
        else 1
    )
    return {
        "is_correct": graded["isCorrect"],
        "points_earned": question.get("points", 1) * graded["fraction"] * factor,
        "explanation": graded["explanation"],
    }
