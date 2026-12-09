"""Pure ranking algorithms with an explicit reference time."""

import math
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

Timestamp = datetime | str | float
RankAlgorithm = Literal[
    "hn", "reddit-hot", "reddit-best", "reddit-controversial", "recency", "score"
]


@dataclass(frozen=True)
class RankItem:
    """The positive and negative signals and the item creation time."""

    ups: float
    downs: float
    created_at: Timestamp


@dataclass(frozen=True)
class RankContext:
    """A deterministic now and optional non-default decay exponent."""

    now: Timestamp
    gravity: float = 1.8


def to_epoch_ms(value: Timestamp) -> float:
    """Normalize an ISO time, datetime or millisecond timestamp."""
    try:
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=UTC)
            value = value.timestamp() * 1000
        if math.isfinite(value):
            return value
    except (ValueError, TypeError, OverflowError, OSError):
        # Report the same failure for invalid text, unsupported types and unrepresentable instants.
        pass
    raise TypeError("rank-score: invalid timestamp")


def hours_between(then: float, now: float) -> float:
    """Return the signed number of hours between epoch millisecond values."""
    return (now - then) / 3_600_000


def sign(value: float) -> int:
    """Return a numeric sign with a single representation for zero."""
    return int(value > 0) - int(value < 0)


def hn_score(item: RankItem, context: RankContext) -> float:
    """Rank net votes using Hacker News time decay."""
    points = max(0, pure_score(item))
    age = max(0, hours_between(to_epoch_ms(item.created_at), to_epoch_ms(context.now)))
    return (points - 1) / (age + 2) ** context.gravity


def reddit_hot_score(item: RankItem, context: RankContext) -> float:
    """Combine logarithmic net score with a time penalty."""
    points = pure_score(item)
    age_seconds = (to_epoch_ms(context.now) - to_epoch_ms(item.created_at)) / 1000
    return sign(points) * math.log10(max(abs(points), 1)) - age_seconds / 45_000


def reddit_best_score(item: RankItem) -> float:
    """Return Reddit's lower-bound Wilson score for the vote proportion."""
    count = item.ups + item.downs
    if not count:
        return 0
    z = 1.2815515655446
    proportion = item.ups / count
    numerator = proportion + (z * z) / (2 * count)
    margin = z * math.sqrt(
        (proportion * (1 - proportion) + (z * z) / (4 * count)) / count
    )
    return max(0, (numerator - margin) / (1 + z * z / count))


def reddit_controversial_score(item: RankItem) -> float:
    """Rank intense, balanced voting above lopsided voting."""
    if min(item.ups, item.downs) <= 0:
        return 0
    return (item.ups + item.downs) * (
        min(item.ups, item.downs) / max(item.ups, item.downs)
    )


def recency_score(item: RankItem, context: RankContext) -> float:
    """Rank by time alone using the configured decay exponent."""
    age = max(0, hours_between(to_epoch_ms(item.created_at), to_epoch_ms(context.now)))
    return 1 / (age + 2) ** context.gravity


def pure_score(item: RankItem) -> float:
    """Return net votes regardless of age."""
    return item.ups - item.downs


def rank_score(algorithm: RankAlgorithm, item: RankItem, context: RankContext) -> float:
    """Apply the named ranking algorithm."""
    match algorithm:
        case "hn":
            return hn_score(item, context)
        case "reddit-hot":
            return reddit_hot_score(item, context)
        case "reddit-best":
            return reddit_best_score(item)
        case "reddit-controversial":
            return reddit_controversial_score(item)
        case "recency":
            return recency_score(item, context)
        case "score":
            return pure_score(item)
        case _:
            raise ValueError(f"Unknown ranking algorithm {algorithm!r}")
