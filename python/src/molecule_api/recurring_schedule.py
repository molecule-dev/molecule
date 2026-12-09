"""Expand Molecule recurrence rules using UTC calendar arithmetic."""

import re
from calendar import monthrange
from collections.abc import Iterator
from datetime import UTC, date, datetime
from typing import Literal, NotRequired, TypedDict

type Frequency = Literal["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]
type Weekday = Literal["MO", "TU", "WE", "TH", "FR", "SA", "SU"]

WEEKDAYS = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")
FREQUENCIES = ("DAILY", "WEEKLY", "MONTHLY", "YEARLY")
DEFAULT_MAX_OCCURRENCES = 1_000
HARD_CEILING = 100_000
_DAY_MS = 86_400_000
_MAX_TIME = 100_000_000 * _DAY_MS
_CYCLE_DAYS = 146_097
_CYCLE_ORIGIN = date(2000, 1, 1).toordinal()
_EPOCH = date(1970, 1, 1).toordinal()
_ISO_DATE = re.compile(
    r"(?P<year>[0-9]{4}|[+-][0-9]{6})"
    r"(?:-(?P<month>[0-9]{2})(?:-(?P<day>[0-9]{2}))?)?"
    r"(?:[Tt ](?P<hour>[0-9]{2}):(?P<minute>[0-9]{2})"
    r"(?::(?P<second>[0-9]{2})(?:\.(?P<subsecond>[0-9]+))?)?"
    r"(?P<zone>[Zz]|[+-][0-9]{2}:?[0-9]{2})?)?"
)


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


def _day_number(year: int, month: int, day: int) -> int:
    # Gregorian years repeat every 400 years. Use datetime inside one cycle
    # and keep the full ECMAScript date range in integer day arithmetic.
    cycles, year_in_cycle = divmod(year - 2000, 400)
    origin = date(2000 + year_in_cycle, month, 1).toordinal()
    return origin - _EPOCH + cycles * _CYCLE_DAYS + day - 1


def _day_parts(day: int) -> tuple[int, int, int]:
    cycles, day_in_cycle = divmod(day + _EPOCH - _CYCLE_ORIGIN, _CYCLE_DAYS)
    calendar_day = date.fromordinal(_CYCLE_ORIGIN + day_in_cycle)
    return calendar_day.year + cycles * 400, calendar_day.month, calendar_day.day


def _utc(value: str | datetime) -> int:
    if isinstance(value, str):
        if parsed := _ISO_DATE.fullmatch(value.strip()):
            result = _parse_iso(parsed)
        else:
            result = _utc(datetime.fromisoformat(value))
    else:
        instant = (
            value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
        )
        days = _day_number(instant.year, instant.month, instant.day)
        seconds = instant.hour * 3600 + instant.minute * 60 + instant.second
        result = days * _DAY_MS + seconds * 1_000 + instant.microsecond // 1_000
    if abs(result) > _MAX_TIME:
        raise ValueError("Date is outside the supported UTC range")
    return result


def _parse_iso(parsed: re.Match[str]) -> int:
    fields = parsed.groupdict()
    year = int(fields["year"])
    month, day = int(fields["month"] or 1), int(fields["day"] or 1)
    hour, minute, second = (
        int(fields[name] or 0) for name in ("hour", "minute", "second")
    )
    fraction = int(((fields["subsecond"] or "") + "000")[:3])
    if (
        fields["year"] == "-000000"
        or not 1 <= month <= 12
        or not 1 <= day <= 31
        or hour > 24
        or minute > 59
        or second > 59
        or (hour == 24 and (minute or second or fraction))
    ):
        raise ValueError("Invalid ISO date or time")
    offset = 0
    zone = fields["zone"]
    if zone and zone[0] in "+-":
        hours, minutes = int(zone[1:3]), int(zone[-2:])
        if hours > 23 or minutes > 59:
            raise ValueError("Invalid UTC offset")
        offset = (hours * 60 + minutes) * (1 if zone[0] == "+" else -1)
    seconds = (hour * 60 + minute - offset) * 60 + second
    return _day_number(year, month, day) * _DAY_MS + seconds * 1_000 + fraction


def _validate_date(field: str, value: str) -> None:
    try:
        _utc(value)
    except (ValueError, AttributeError, OverflowError) as error:
        raise ValueError(f"Invalid {field}: {value}") from error


def _validate_unique(field: str, values: list[Weekday] | list[int]) -> None:
    if len(set(values)) != len(values):
        raise ValueError(f"Duplicate {field} values: {', '.join(map(str, values))}")


def _integer(value: object) -> bool:
    return type(value) is int or (type(value) is float and value.is_integer())


def validate_rule(rule: RecurrenceRule) -> None:
    """Raise ValueError for unsupported frequencies, dates or filters."""
    if not isinstance(rule, dict):
        raise ValueError("RecurrenceRule must be an object")  # noqa: TRY004
    if rule.get("frequency") not in FREQUENCIES:
        raise ValueError(f"Invalid frequency: {rule.get('frequency')}")
    start = rule.get("startDate")
    if not isinstance(start, str):
        raise ValueError(f"Invalid startDate: {start}")  # noqa: TRY004
    _validate_date("startDate", start)
    if "until" in rule:
        _validate_date("until", rule["until"])
    for field in ("interval", "count"):
        if field in rule:
            value = rule[field]
            if not _integer(value) or value < 1:
                raise ValueError(f"{field} must be a positive integer, got {value}")
    days = rule.get("byDay", [])
    for day in days:
        if day not in WEEKDAYS:
            raise ValueError(f"Invalid byDay: {day}")
    _validate_unique("byDay", days)
    for field, minimum, maximum in (("byMonthDay", -31, 31), ("byMonth", 1, 12)):
        values = rule.get(field, [])
        for value in values:
            if not _integer(value) or not minimum <= value <= maximum or value == 0:
                raise ValueError(f"Invalid {field} value: {value}")
        _validate_unique(field, values)


def _date_utc_year(year: int) -> int:
    """Match the source utility's Date.UTC treatment of years zero through 99."""
    return year + 1900 if 0 <= year <= 99 else year


def _month_days(
    year: int, month: int, days: list[int], weekdays: list[Weekday]
) -> Iterator[int]:
    year = _date_utc_year(year)
    last = monthrange(year, month)[1]
    for day in sorted(
        int(value) if value > 0 else last + int(value) + 1 for value in days
    ):
        if 1 <= day <= last:
            candidate = _day_number(year, month, day)
            if not weekdays or WEEKDAYS[(candidate + 3) % 7] in weekdays:
                yield candidate


def _candidates(rule: RecurrenceRule, seed: int) -> Iterator[int]:
    interval = int(rule.get("interval", 1))
    frequency = rule["frequency"]
    weekdays = rule.get("byDay", [])
    seed_day, clock = divmod(seed, _DAY_MS)
    year, month, day = _day_parts(seed_day)
    if frequency == "DAILY":
        start = _day_number(_date_utc_year(year), month, day)
        for block in range(HARD_CEILING):
            yield (start + block * interval) * _DAY_MS + clock
    elif frequency == "WEEKLY":
        weekday = (seed_day + 3) % 7
        anchor = _day_number(_date_utc_year(year), month, day) - weekday
        if abs(anchor * _DAY_MS) > _MAX_TIME:
            return
        anchor_year, anchor_month, anchor_day = _day_parts(anchor)
        anchor = _day_number(_date_utc_year(anchor_year), anchor_month, anchor_day)
        offsets = sorted(WEEKDAYS.index(code) for code in weekdays) or [weekday]
        for block in range(HARD_CEILING):
            week = anchor + 7 * block * interval
            if week * _DAY_MS > _MAX_TIME:
                return
            week_year, week_month, week_day = _day_parts(week)
            week = _day_number(_date_utc_year(week_year), week_month, week_day)
            for offset in offsets:
                candidate_year, candidate_month, candidate_day = _day_parts(
                    week + offset
                )
                candidate = _day_number(
                    _date_utc_year(candidate_year), candidate_month, candidate_day
                )
                yield candidate * _DAY_MS + clock
    elif frequency == "MONTHLY":
        days = rule.get("byMonthDay") or [day]
        for block in range(HARD_CEILING):
            years, month_index = divmod(month - 1 + block * interval, 12)
            if year + years > 275_760:
                return
            for candidate in _month_days(year + years, month_index + 1, days, weekdays):
                yield candidate * _DAY_MS + clock
    else:
        days = rule.get("byMonthDay") or [day]
        months = sorted(map(int, rule.get("byMonth") or [month]))
        for block in range(HARD_CEILING):
            candidate_year = year + block * interval
            if candidate_year > 275_760:
                return
            for candidate_month in months:
                for candidate in _month_days(
                    candidate_year, candidate_month, days, weekdays
                ):
                    yield candidate * _DAY_MS + clock


def _occurrences(rule: RecurrenceRule) -> Iterator[int]:
    seed = _utc(rule["startDate"])
    until = _utc(rule["until"]) if "until" in rule else _MAX_TIME
    count = rule.get("count")
    yielded = 0
    for candidate in _candidates(rule, seed):
        if candidate < seed:
            continue
        if candidate > until:
            return
        yield candidate
        yielded += 1
        if yielded == count:
            return


def _isoformat(value: int) -> str:
    days, clock = divmod(value, _DAY_MS)
    year, month, day = _day_parts(days)
    seconds, millisecond = divmod(clock, 1_000)
    minutes, second = divmod(seconds, 60)
    hour, minute = divmod(minutes, 60)
    year_text = f"{year:04d}" if 0 <= year <= 9999 else f"{year:+07d}"
    return f"{year_text}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}.{millisecond:03d}Z"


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
    except (ValueError, OverflowError):
        return None
    return next(
        (_isoformat(instant) for instant in _occurrences(rule) if instant >= lower),
        None,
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
    except (ValueError, AttributeError, KeyError, OverflowError) as error:
        raise ValueError(
            "OccurrenceWindow.start and end must be valid ISO date strings"
        ) from error
    if end <= start:
        return []
    maximum = (options or {}).get("maxOccurrences", DEFAULT_MAX_OCCURRENCES)
    result = []
    for instant in _occurrences(rule):
        if instant >= end:
            break
        if instant >= start:
            result.append(_isoformat(instant))
            if len(result) >= maximum:
                break
    return result
