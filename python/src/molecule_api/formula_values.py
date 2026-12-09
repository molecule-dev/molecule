"""Spreadsheet value coercion, ordering, and Excel serial dates."""

import math
import re
from datetime import UTC, date, datetime, timedelta
from typing import Literal, NotRequired, TypedDict

from typing_extensions import TypeIs

from molecule_api.formula_syntax import FormulaErrorCode

_EXCEL_EPOCH = datetime(1899, 12, 30, tzinfo=UTC)


class FormulaError(TypedDict):
    type: Literal["error"]
    code: FormulaErrorCode
    message: NotRequired[str]


type CellValue = float | int | str | bool | date | datetime | None | FormulaError


def make_error(code: FormulaErrorCode, message: str | None = None) -> FormulaError:
    result: FormulaError = {"type": "error", "code": code}
    if message is not None:
        result["message"] = message
    return result


def is_error(value: object) -> TypeIs[FormulaError]:
    return isinstance(value, dict) and value.get("type") == "error"


def first_error(values: list[CellValue]) -> FormulaError | None:
    return next((value for value in values if is_error(value)), None)


def as_utc(value: date) -> datetime:
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
        )
    return datetime(value.year, value.month, value.day, tzinfo=UTC)


def date_to_serial(value: date) -> float:
    return (as_utc(value) - _EXCEL_EPOCH).total_seconds() / 86_400


def serial_to_date(serial: float) -> datetime:
    return _EXCEL_EPOCH + timedelta(milliseconds=math.trunc(serial * 86_400_000))


def to_number(value: CellValue) -> float | FormulaError:
    if is_error(value):
        return value
    if value is None:
        return 0
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, date):
        return date_to_serial(value)
    text = value.strip()
    if not text:
        return 0
    try:
        if re.fullmatch(r"0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+", text):
            number = float(int(text, 0))
        elif re.fullmatch(
            r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", text
        ):
            number = float(text)
        else:
            number = math.nan
    except (ValueError, OverflowError):
        number = math.nan
    return (
        number
        if math.isfinite(number)
        else make_error("#VALUE!", f'Cannot coerce "{value}" to number')
    )


def to_string_value(value: CellValue) -> str | FormulaError:
    if is_error(value):
        return value
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, date):
        return as_utc(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if not math.isfinite(value):
        return make_error("#NUM!")
    if value == 0:
        return "0"
    if isinstance(value, int) or (value.is_integer() and abs(value) < 1e21):
        return str(int(value))
    text = repr(value)
    if 1e-6 <= abs(value) < 1e21 and "e" in text:
        from decimal import Decimal

        return format(Decimal(text), "f")
    return re.sub(r"e([+-])0+([0-9]+)$", r"e\1\2", text)


def to_boolean(value: CellValue) -> bool | FormulaError:
    if is_error(value):
        return value
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        text = value.strip().upper()
        if text in {"TRUE", "FALSE"}:
            return text == "TRUE"
        return make_error("#VALUE!", f'Cannot coerce "{value}" to boolean')
    return make_error("#VALUE!")


def compare_values(left: CellValue, right: CellValue) -> int | FormulaError:
    if is_error(left):
        return left
    if is_error(right):
        return right
    if isinstance(left, str) and isinstance(right, str):
        left_text = left.upper().encode("utf-16-be", errors="surrogatepass")
        right_text = right.upper().encode("utf-16-be", errors="surrogatepass")
        return (left_text > right_text) - (left_text < right_text)
    if isinstance(left, str):
        return 1
    if isinstance(right, str) and not isinstance(left, date):
        return -1
    a = to_number(left)
    if is_error(a):
        return a
    b = to_number(right)
    if is_error(b):
        return b
    return 0 if a == b else -1 if a < b else 1
