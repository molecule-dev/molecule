"""Expand Molecule recurrence rules using UTC calendar arithmetic."""

from calendar import monthrange
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Literal, NotRequired, TypedDict

type Frequency = Literal["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]
type Weekday = Literal["MO", "TU", "WE", "TH", "FR", "SA", "SU"]

WEEKDAYS = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")
FREQUENCIES = ("DAILY", "WEEKLY", "MONTHLY", "YEARLY")
DEFAULT_MAX_OCCURRENCES = 1_000
HARD_CEILING = 100_000


class RecurrenceRule(TypedDict):
    frequency: Frequency
    startDate: str
    interval: NotRequired[int]
    byDay: NotRequired[list[Weekday]]
    byMonthDay: NotRequired[list[int]]
    byMonth: NotRequired[list[int]]
    count: NotRequired[int]
    until: NotRequired[str]


class OccurrenceWindow(TypedDict):
    start: str
    end: str


class OccurrenceOptions(TypedDict, total=False):
    maxOccurrences: int


def _utc(value: str | datetime) -> datetime:
    date = datetime.fromisoformat(value) if isinstance(value, str) else value
    date = date.replace(tzinfo=UTC) if date.tzinfo is None else date.astimezone(UTC)
    return date.replace(microsecond=date.microsecond // 1000 * 1000)


def _validate_date(field: str, value: str) -> None:
    try:
        _utc(value)
    except (ValueError, AttributeError, OverflowError) as error:
        raise ValueError(f"Invalid {field}: {value}") from error


def _validate_unique(field: str, values: list[Weekday] | list[int]) -> None:
    if len(set(values)) != len(values):
        raise ValueError(f"Duplicate {field} values: {', '.join(map(str, values))}")


def validate_rule(rule: RecurrenceRule) -> None:
    """Raise ValueError for unsupported frequencies, dates or filters."""
    if not isinstance(rule, dict):
        raise ValueError("RecurrenceRule must be an object")
    if rule.get("frequency") not in FREQUENCIES:
        raise ValueError(f"Invalid frequency: {rule.get('frequency')}")
    start = rule.get("startDate")
    if not isinstance(start, str):
        raise ValueError(f"Invalid startDate: {start}")
    _validate_date("startDate", start)
    if "until" in rule:
        _validate_date("until", rule["until"])
    for field in ("interval", "count"):
        if field in rule:
            value = rule[field]
            if type(value) is not int or value < 1:
                raise ValueError(f"{field} must be a positive integer, got {value}")
    days = rule.get("byDay", [])
    for day in days:
        if day not in WEEKDAYS:
            raise ValueError(f"Invalid byDay: {day}")
    _validate_unique("byDay", days)
    for field, minimum, maximum in (("byMonthDay", -31, 31), ("byMonth", 1, 12)):
        values = rule.get(field, [])
        for value in values:
            if type(value) is not int or not minimum <= value <= maximum or value == 0:
                raise ValueError(f"Invalid {field} value: {value}")
        _validate_unique(field, values)


def _month_days(
    seed: datetime, year: int, month: int, days: list[int], weekdays: list[Weekday]
) -> Iterator[datetime]:
    last = monthrange(year, month)[1]
    for day in sorted(value if value > 0 else last + value + 1 for value in days):
        if 1 <= day <= last:
            candidate = seed.replace(year=year, month=month, day=day)
            if not weekdays or WEEKDAYS[candidate.weekday()] in weekdays:
                yield candidate


def _candidates(rule: RecurrenceRule, seed: datetime) -> Iterator[datetime]:
    interval = rule.get("interval", 1)
    frequency = rule["frequency"]
    weekdays = rule.get("byDay", [])
    if frequency == "DAILY":
        for block in range(HARD_CEILING):
            yield seed + timedelta(days=block * interval)
    elif frequency == "WEEKLY":
        seed_weekday = seed.weekday()
        offsets = sorted(WEEKDAYS.index(day) - seed_weekday for day in weekdays) or [0]
        for block in range(HARD_CEILING):
            for offset in offsets:
                days_ahead = 7 * block * interval + offset
                if days_ahead >= 0:
                    yield seed + timedelta(days=days_ahead)
    elif frequency == "MONTHLY":
        days = rule.get("byMonthDay") or [seed.day]
        for block in range(HARD_CEILING):
            years, month = divmod(seed.month - 1 + block * interval, 12)
            year = seed.year + years
            if year > datetime.max.year:
                return
            yield from _month_days(seed, year, month + 1, days, weekdays)
    else:
        days = rule.get("byMonthDay") or [seed.day]
        months = sorted(rule.get("byMonth") or [seed.month])
        for block in range(HARD_CEILING):
            year = seed.year + block * interval
            if year > datetime.max.year:
                return
            for month in months:
                yield from _month_days(seed, year, month, days, weekdays)


def _occurrences(rule: RecurrenceRule) -> Iterator[datetime]:
    seed = _utc(rule["startDate"])
    until = _utc(rule["until"]) if "until" in rule else None
    count = rule.get("count")
    yielded = 0
    try:
        for candidate in _candidates(rule, seed):
            if candidate < seed:
                continue
            if until is not None and candidate > until:
                return
            yield candidate
            yielded += 1
            if yielded == count:
                return
    except OverflowError:
        # Python datetime cannot represent dates after year 9999.
        return


def _isoformat(date: datetime) -> str:
    return date.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def next_occurrence(
    rule: RecurrenceRule,
    after: str | datetime | None = None,
    options: OccurrenceOptions | None = None,
) -> str | None:
    """Return the next occurrence at or after the lower bound."""
    validate_rule(rule)
    if (options or {}).get("maxOccurrences", DEFAULT_MAX_OCCURRENCES) < 1:
        return None
    try:
        lower = _utc(rule["startDate"] if after is None else after)
    except ValueError:
        return None
    return next(
        (_isoformat(date) for date in _occurrences(rule) if date >= lower), None
    )


def expand_occurrences(
    rule: RecurrenceRule,
    window: OccurrenceWindow,
    options: OccurrenceOptions | None = None,
) -> list[str]:
    """Return occurrences in the half-open UTC window."""
    validate_rule(rule)
    try:
        start, end = _utc(window["start"]), _utc(window["end"])
    except (ValueError, AttributeError, KeyError) as error:
        raise ValueError(
            "OccurrenceWindow.start and end must be valid ISO date strings"
        ) from error
    if end <= start:
        return []
    maximum = (options or {}).get("maxOccurrences", DEFAULT_MAX_OCCURRENCES)
    result = []
    for date in _occurrences(rule):
        if date >= end:
            break
        if date >= start:
            result.append(_isoformat(date))
            if len(result) >= maximum:
                break
    return result
