"""The spreadsheet functions exposed by the formula evaluator."""

import math
import operator
import re
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime, timedelta
from fnmatch import fnmatchcase
from functools import partial
from types import MappingProxyType

from molecule_api.formula_values import (
    CellValue,
    FormulaError,
    as_utc,
    compare_values,
    date_to_serial,
    first_error,
    is_error,
    make_error,
    serial_to_date,
    to_boolean,
    to_number,
    to_string_value,
)

type FormulaArg = CellValue | list[CellValue]
type Clock = Callable[[], datetime]
type FormulaFunction = Callable[[list[FormulaArg], Clock], CellValue]

COMPARISONS: dict[str, Callable[[int, int], bool]] = {
    "=": operator.eq,
    "<>": operator.ne,
    "<": operator.lt,
    "<=": operator.le,
    ">": operator.gt,
    ">=": operator.ge,
}


def _scalar(arg: FormulaArg) -> CellValue:
    return (arg[0] if arg else None) if isinstance(arg, list) else arg


def _array(arg: FormulaArg) -> list[CellValue]:
    return arg if isinstance(arg, list) else [arg]


def _flatten(args: list[FormulaArg]) -> list[CellValue]:
    return [value for argument in args for value in _array(argument)]


def _argument(
    args: list[FormulaArg], index: int, default: CellValue = None
) -> CellValue:
    return _scalar(args[index]) if index < len(args) else default


def _numeric(value: CellValue) -> float:
    if isinstance(value, date):
        return date_to_serial(value)
    return float(value) if isinstance(value, (int, float)) else 0


def _aggregate(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    flat = _flatten(args)
    if which == "COUNT":
        return sum(
            type(value) in {float, int} or isinstance(value, date) for value in flat
        )
    if which == "COUNTA":
        return sum(value is not None and value != "" for value in flat)
    if (error := first_error(flat)) is not None:
        return error
    numbers = [
        _numeric(value) for value in flat if isinstance(value, (float, int, date))
    ]
    if which == "SUM":
        return sum(numbers)
    if which == "AVERAGE":
        return sum(numbers) / len(numbers) if numbers else make_error("#DIV/0!")
    if which == "MIN":
        return min(numbers, default=0)
    return max(numbers, default=0)


def _matches(value: CellValue, criteria: CellValue) -> bool:
    if is_error(value) or is_error(criteria):
        return False
    candidate = to_string_value(criteria) if not isinstance(criteria, date) else ""
    if is_error(candidate):
        return False
    match = re.fullmatch(r"(<=|>=|<>|<|>|=)?(.*)", candidate)
    op, raw = (match[1] or "=", match[2]) if match else ("=", "")
    rhs: CellValue = raw
    numeric = to_number(raw)
    if raw.strip() and not is_error(numeric):
        rhs = numeric
    if raw.upper() in {"TRUE", "FALSE"}:
        rhs = raw.upper() == "TRUE"
    if op == "=" and isinstance(rhs, str) and ("*" in rhs or "?" in rhs):
        return (
            isinstance(value, str)
            and not any(char in value for char in "\r\n\u2028\u2029")
            and fnmatchcase(_regex_units(value), _regex_units(rhs).replace("[", "[[]"))
        )
    comparison = compare_values(value, rhs)
    return not is_error(comparison) and COMPARISONS[op](comparison, 0)


def _regex_units(text: str) -> str:
    """Case-fold the UTF-16 units used by JavaScript's non-Unicode regexes."""
    encoded = text.encode("utf-16-be", errors="surrogatepass")
    units = []
    for offset in range(0, len(encoded), 2):
        unit = chr(int.from_bytes(encoded[offset : offset + 2], "big"))
        upper = unit.upper()
        units.append(
            upper
            if len(upper) == 1 and (unit.isascii() or not upper.isascii())
            else unit
        )
    return "".join(units)


def _conditional_aggregate(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    if which == "COUNTIF" and len(args) != 2:
        return make_error("#VALUE!", "COUNTIF requires exactly 2 arguments")
    if which == "SUMIF" and len(args) not in {2, 3}:
        return make_error("#VALUE!", "SUMIF requires 2 or 3 arguments")
    candidates = _array(args[0])
    criteria = _scalar(args[1])
    if is_error(criteria):
        return criteria
    targets = _array(args[2]) if len(args) == 3 else candidates
    total = 0.0
    for index, value in enumerate(candidates):
        if is_error(value):
            return value
        if _matches(value, criteria):
            if which == "COUNTIF":
                total += 1
            elif index < len(targets):
                target = targets[index]
                if is_error(target):
                    return target
                total += _numeric(target)
    return total


def _if(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) not in {2, 3}:
        return make_error("#VALUE!", "IF requires 2 or 3 arguments")
    condition = to_boolean(_scalar(args[0]))
    if is_error(condition):
        return condition
    return _argument(args, 1) if condition else _argument(args, 2, False)


def _logical(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    if which == "NOT":
        if len(args) != 1:
            return make_error("#VALUE!", "NOT requires exactly 1 argument")
        condition = to_boolean(_scalar(args[0]))
        return condition if is_error(condition) else not condition
    flat = _flatten(args)
    if not flat:
        return make_error("#VALUE!", f"{which} requires at least one argument")
    target = which == "OR"
    for value in flat:
        condition = to_boolean(value)
        if is_error(condition) or condition == target:
            return condition
    return not target


def _ifs(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) < 2 or len(args) % 2:
        return make_error("#VALUE!", "IFS requires pairs of (condition, value)")
    for condition_arg, value in zip(args[::2], args[1::2], strict=True):
        condition = to_boolean(_scalar(condition_arg))
        if is_error(condition):
            return condition
        if condition:
            return _scalar(value)
    return make_error("#N/A", "IFS: no condition matched")


def _switch(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) < 3:
        return make_error("#VALUE!", "SWITCH requires at least 3 arguments")
    subject = _scalar(args[0])
    if is_error(subject):
        return subject
    for index in range(1, len(args) - 1, 2):
        candidate = _scalar(args[index])
        if is_error(candidate):
            return candidate
        if compare_values(subject, candidate) == 0:
            return _scalar(args[index + 1])
    return (
        _scalar(args[-1])
        if len(args) % 2 == 0
        else make_error("#N/A", "SWITCH: no case matched")
    )


def _iferror(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) != 2:
        return make_error("#VALUE!", "IFERROR requires 2 arguments")
    value = _scalar(args[0])
    return _scalar(args[1]) if is_error(value) else value


def _inspect(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    value = _argument(args, 0)
    if which == "ISERROR":
        return is_error(value)
    if which == "ISNUMBER":
        return type(value) in {int, float}
    return value is None


def _concat(args: list[FormulaArg], _: Clock) -> CellValue:
    parts = []
    for value in _flatten(args):
        text = to_string_value(value)
        if is_error(text):
            return text
        parts.append(text)
    return "".join(parts)


def _string(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    if which == "MID" and len(args) != 3:
        return make_error("#VALUE!", "MID requires 3 arguments")
    text = to_string_value(_argument(args, 0))
    if is_error(text):
        return text
    if which == "TRIM":
        return " ".join(text.split())
    if which == "UPPER":
        return text.upper()
    if which == "LOWER":
        return text.lower()
    encoded = text.encode("utf-16-le", errors="surrogatepass")
    if which == "LEN":
        return len(encoded) // 2
    amount = to_number(_argument(args, 1, 1))
    if is_error(amount):
        return amount
    if amount < 0 or not math.isfinite(amount):
        return make_error("#VALUE!")
    count = math.floor(amount) * 2
    if which == "LEFT":
        selected = encoded[:count]
    elif which == "RIGHT":
        selected = encoded[-count:] if amount != 0 else b""
    else:
        length = to_number(_argument(args, 2))
        if is_error(length):
            return length
        if amount < 1 or length < 0 or not math.isfinite(length):
            return make_error("#VALUE!")
        selected = encoded[count - 2 : count - 2 + math.floor(length) * 2]
    return selected.decode("utf-16-le", errors="surrogatepass")


def _substitute(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) not in {3, 4}:
        return make_error("#VALUE!", "SUBSTITUTE requires 3 or 4 arguments")
    parts = []
    for arg in args[:3]:
        part = to_string_value(_scalar(arg))
        if is_error(part):
            return part
        parts.append(part)
    text, old, new = parts
    if not old:
        return text
    if len(args) == 3:
        return text.replace(old, new)
    instance = to_number(_scalar(args[3]))
    if is_error(instance):
        return instance
    if instance < 1:
        return make_error("#VALUE!")
    if not math.isfinite(instance):
        return text
    split = text.split(old, math.floor(instance))
    return (
        old.join(split[:-1]) + new + split[-1]
        if len(split) > math.floor(instance)
        else text
    )


def power(left: float, right: float) -> float | FormulaError:
    try:
        value = math.pow(left, right)
    except (ValueError, OverflowError):
        return make_error("#NUM!")
    return value if math.isfinite(value) else make_error("#NUM!")


def _math(which: str, args: list[FormulaArg], _: Clock) -> CellValue:
    if which in {"MOD", "POWER"} and len(args) != 2:
        return make_error("#VALUE!", f"{which} requires 2 arguments")
    a = to_number(_argument(args, 0, 0))
    if is_error(a):
        return a
    if which == "ABS":
        return abs(a)
    if which == "SQRT":
        return make_error("#NUM!") if a < 0 else math.sqrt(a)
    if which == "INT":
        return math.floor(a) if math.isfinite(a) else a
    b = to_number(_argument(args, 1, 0 if which == "ROUND" else 1))
    if is_error(b):
        return b
    if which == "POWER":
        return power(a, b)
    if which == "ROUND":
        try:
            multiplier = 10.0 ** math.floor(b)
            return math.floor(a * multiplier + 0.5) / multiplier
        except (ValueError, OverflowError, ZeroDivisionError):
            return math.nan
    if b == 0:
        return 0 if which == "CEILING" else make_error("#DIV/0!")
    if not math.isfinite(a / b):
        return math.nan
    if which == "MOD":
        return a - b * math.floor(a / b)
    return (math.ceil(a / b) if which == "CEILING" else math.floor(a / b)) * b


def _as_date(value: CellValue) -> datetime | FormulaError:
    if isinstance(value, date):
        return as_utc(value)
    serial = to_number(value)
    if is_error(serial):
        return serial
    try:
        return serial_to_date(serial)
    except (ValueError, OverflowError):
        return make_error("#NUM!")


def _date(which: str, args: list[FormulaArg], clock: Clock) -> CellValue:
    if which == "NOW":
        return clock()
    if which == "TODAY":
        return as_utc(clock()).replace(hour=0, minute=0, second=0, microsecond=0)
    if which == "DATE":
        if len(args) != 3:
            return make_error("#VALUE!", "DATE requires 3 arguments")
        numbers = []
        for arg in args:
            number = to_number(_scalar(arg))
            if is_error(number):
                return number
            numbers.append(number)
        year, month, day = numbers
        try:
            year = math.trunc(year + 1900 if year < 100 else year)
            carry, month = divmod(math.floor(month) - 1, 12)
            return datetime(year + carry, month + 1, 1, tzinfo=UTC) + timedelta(
                days=math.floor(day) - 1
            )
        except (ValueError, OverflowError):
            return make_error("#NUM!")
    when = _as_date(_argument(args, 0))
    if is_error(when):
        return when
    return {"YEAR": when.year, "MONTH": when.month, "DAY": when.day}[which]


def _datediff(args: list[FormulaArg], _: Clock) -> CellValue:
    if len(args) != 3:
        return make_error("#VALUE!", "DATEDIFF requires 3 arguments")
    for arg in args:
        value = _scalar(arg)
        if is_error(value):
            return value
    start = _as_date(_scalar(args[0]))
    if is_error(start):
        return start
    end = _as_date(_scalar(args[1]))
    if is_error(end):
        return end
    unit = to_string_value(_scalar(args[2]))
    if is_error(unit):
        return unit
    unit = unit.upper()
    seconds = {"D": 86_400, "H": 3_600, "MIN": 60, "S": 1}
    if unit in seconds:
        return math.trunc((end - start).total_seconds() / seconds[unit])
    years = end.year - start.year
    if unit == "M":
        return years * 12 + end.month - start.month - (end.day < start.day)
    if unit == "Y":
        return years - ((end.month, end.day) < (start.month, start.day))
    return make_error("#NUM!", f"Unknown unit: {unit}")


BUILTIN_FUNCTIONS: Mapping[str, FormulaFunction] = MappingProxyType(
    {
        **{
            key: partial(_aggregate, key)
            for key in ("SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA")
        },
        "AVG": partial(_aggregate, "AVERAGE"),
        **{key: partial(_conditional_aggregate, key) for key in ("COUNTIF", "SUMIF")},
        "IF": _if,
        "IFS": _ifs,
        "SWITCH": _switch,
        "IFERROR": _iferror,
        **{key: partial(_logical, key) for key in ("AND", "OR", "NOT")},
        **{key: partial(_inspect, key) for key in ("ISERROR", "ISNUMBER", "ISBLANK")},
        "CONCAT": _concat,
        "CONCATENATE": _concat,
        "SUBSTITUTE": _substitute,
        **{
            key: partial(_string, key)
            for key in ("LEFT", "RIGHT", "MID", "LEN", "TRIM", "UPPER", "LOWER")
        },
        **{
            key: partial(_math, key)
            for key in (
                "ROUND",
                "ABS",
                "MOD",
                "POWER",
                "SQRT",
                "INT",
                "CEILING",
                "FLOOR",
            )
        },
        **{
            key: partial(_date, key)
            for key in ("DATE", "TODAY", "NOW", "YEAR", "MONTH", "DAY")
        },
        "DATEDIFF": _datediff,
        "DATEDIF": _datediff,
    }
)
