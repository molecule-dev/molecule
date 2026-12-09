"""Parse node-cron patterns and find matching local wall-clock times."""

import re
from bisect import bisect_left, bisect_right
from calendar import monthrange
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

_ALIASES = {
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
    "@monthly": "0 0 1 * *",
    "@weekly": "0 0 * * 0",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@hourly": "0 * * * *",
}
_MONTHS = (
    "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE",
    "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER",
)
_WEEKDAYS = ("SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY")
_RANGE = re.compile(r"(\d+)-(\d+)(?:/(\d+))?")
_WEEKDAY = re.compile(r"([0-7])(?:L|#([1-5]))")
_NEAREST = re.compile(r"(\d{1,2}|L)W")
_OFFSET = re.compile(r"L-(\d{1,2})")


def _names(field: str, names: tuple[str, ...], first: int) -> str:
    for index, name in enumerate(names, first):
        field = field.replace(name, str(index))
    for index, name in enumerate(names, first):
        field = field.replace(name[:3], str(index))
    return field


def _numeric(
    token: str, lower: int, upper: int, *, maximum: int | None = None
) -> tuple[int, ...]:
    limit = upper if maximum is None else maximum
    if re.fullmatch(r"\d+", token):
        point = int(token)
        if lower <= point <= limit:
            return (point,)
        raise ValueError("Cron value is out of range")
    if token == "*" or token.startswith("*/"):
        token = f"{lower}-{upper}" + token[1:]
    match = _RANGE.fullmatch(token)
    if match is None:
        raise ValueError("Invalid cron field")
    first, last, step = (int(value or "1") for value in match.groups())
    if step < 1:
        raise ValueError("Invalid cron range")
    if first <= last:
        selected_last = first + (last - first) // step * step
        if first < lower or selected_last > limit:
            raise ValueError("Invalid cron range")
        return tuple(range(first, selected_last + 1, step))
    size = upper - lower + 1
    end = first + (last - first) % size
    values = tuple(
        value - size if value > upper else value
        for value in range(first, end + 1, step)
    )
    if any(not lower <= value <= limit for value in values):
        raise ValueError("Invalid cron range")
    return values


def _values(field: str, lower: int, upper: int) -> tuple[int, ...]:
    values = {
        value for token in field.split(",") for value in _numeric(token, lower, upper)
    }
    return tuple(sorted(values))


def _nearest_weekday(day: date, target: int, final: int) -> int:
    if target > final:
        return 0
    weekday = day.replace(day=target).weekday()
    if weekday == 5:
        return target + 2 if target == 1 else target - 1
    if weekday == 6:
        return target - 2 if target == final else target + 1
    return target


@dataclass(frozen=True)
class LocalCronPattern:
    seconds: tuple[int, ...]
    minutes: tuple[int, ...]
    hours: tuple[int, ...]
    months: tuple[int, ...]
    dates: frozenset[int]
    final_offsets: tuple[int, ...]
    nearest_days: tuple[int | None, ...]
    weekdays: frozenset[int]
    weekday_positions: tuple[tuple[int, int | None], ...]

    @classmethod
    def parse(cls, expression: str, job: str) -> "LocalCronPattern":
        try:
            return cls._parse(expression)
        except ValueError:
            raise ValueError(
                f"Invalid cron expression for job {job!r}: {expression!r}."
            ) from None

    @classmethod
    def _parse(cls, expression: str) -> "LocalCronPattern":
        expression = _ALIASES.get(expression.strip().lower(), expression)
        fields = re.sub(r"\s{2,}", " ", expression.strip()).upper().split(" ")
        if len(fields) == 5:
            fields.insert(0, "0")
        seconds, minutes, hours, day, month, weekday = fields
        months = _names(month, _MONTHS, 1)
        weekdays = _names(weekday, _WEEKDAYS, 0)

        dates, offsets, nearest = set(), [], []
        for token in ("*" if day == "?" else day).split(","):
            if token == "L":
                offsets.append(0)
            elif match := _OFFSET.fullmatch(token):
                offset = int(match[1])
                if not 1 <= offset <= 30:
                    raise ValueError("Cron date offset is out of range")
                offsets.append(offset)
            elif match := _NEAREST.fullmatch(token):
                target = None if match[1] == "L" else int(match[1])
                if target is not None and not 1 <= target <= 31:
                    raise ValueError("Cron weekday target is out of range")
                nearest.append(target)
            else:
                dates.update(_numeric(token, 1, 31))

        simple_weekdays, positions = set(), []
        for token in ("*" if weekdays == "?" else weekdays).split(","):
            if match := _WEEKDAY.fullmatch(token):
                place = int(match[2]) if match[2] else None
                positions.append((int(match[1]) % 7, place))
            else:
                simple_weekdays.update(value % 7 for value in _numeric(token, 0, 6, maximum=7))
        return cls(
            _values(seconds, 0, 59),
            _values(minutes, 0, 59),
            _values(hours, 0, 23),
            _values(months, 1, 12),
            frozenset(dates),
            tuple(offsets),
            tuple(nearest),
            frozenset(simple_weekdays),
            tuple(positions),
        )

    def matches_day(self, day: date) -> bool:
        if day.month not in self.months:
            return False
        final = monthrange(day.year, day.month)[1]
        weekday = (day.weekday() + 1) % 7
        if weekday not in self.weekdays and not any(
            weekday == wanted
            and (day.day + 7 > final if position is None else (day.day - 1) // 7 + 1 == position)
            for wanted, position in self.weekday_positions
        ):
            return False
        return (
            day.day in self.dates
            or final - day.day in self.final_offsets
            or any(
                _nearest_weekday(day, final if target is None else target, final) == day.day
                for target in self.nearest_days
            )
        )

    def after(self, base: datetime) -> Iterator[datetime]:
        day = base.date()
        lower_bound: time | None = base.time()
        for _ in range(366 * 100):
            if self.matches_day(day):
                yield from self._on_day(day, lower_bound)
            if day == date.max:
                return
            day += timedelta(days=1)
            lower_bound = None

    def _on_day(self, day: date, lower: time | None) -> Iterator[datetime]:
        start_hour = bisect_left(self.hours, lower.hour) if lower else 0
        for hour in self.hours[start_hour:]:
            same_hour = lower if lower is not None and hour == lower.hour else None
            start_minute = bisect_left(self.minutes, same_hour.minute) if same_hour else 0
            for minute in self.minutes[start_minute:]:
                same_minute = same_hour if same_hour and minute == same_hour.minute else None
                start_second = bisect_right(self.seconds, same_minute.second) if same_minute else 0
                for second in self.seconds[start_second:]:
                    yield datetime.combine(day, time(hour, minute, second))
