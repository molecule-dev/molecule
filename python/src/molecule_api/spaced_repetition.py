"""SM-2 review scheduling with exact elapsed-day intervals."""

import math
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

DEFAULT_EASE_FACTOR = 2.5
MIN_EASE_FACTOR = 1.3
Grade = Literal[0, 1, 2, 3, 4, 5]


@dataclass(frozen=True)
class SpacedRepetitionState:
    """Persisted review statistics and the absolute next review time."""

    ease_factor: float
    interval_days: int
    repetitions: int
    lapses: int
    next_review: datetime


def _instant(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(UTC)
    return now.astimezone(UTC) if now.tzinfo is not None else now.replace(tzinfo=UTC)


def initial_sm2_state(now: datetime | None = None) -> SpacedRepetitionState:
    """Start an unreviewed item due at the supplied time."""
    return SpacedRepetitionState(DEFAULT_EASE_FACTOR, 0, 0, 0, _instant(now))


def review_sm2(
    state: SpacedRepetitionState, quality: Grade, *, now: datetime | None = None
) -> SpacedRepetitionState:
    """Apply a graded review without mutating the existing record."""
    difference = 5 - quality
    ease = max(
        MIN_EASE_FACTOR,
        state.ease_factor + (0.1 - difference * (0.08 + difference * 0.02)),
    )
    lapses = state.lapses
    if quality < 3:
        repetitions, interval = 0, 1
        lapses += 1
    else:
        repetitions = state.repetitions + 1
        if repetitions == 1:
            interval = 1
        elif repetitions == 2:
            interval = 6
        else:
            interval = math.floor(state.interval_days * ease + 0.5)
    return SpacedRepetitionState(
        ease, interval, repetitions, lapses, _instant(now) + timedelta(days=interval)
    )
