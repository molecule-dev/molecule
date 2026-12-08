"""Value coercion for data shared with JavaScript contracts."""

import json
import re
from collections.abc import Mapping
from decimal import Decimal
from math import isfinite, isnan

UNDEFINED = object()
JS_SPACE_CLASS = (
    "\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_EDGE_SPACE = re.compile(rf"^[{JS_SPACE_CLASS}]+|[{JS_SPACE_CLASS}]+$")
_DECIMAL_PREFIX = re.compile(rf"^[{JS_SPACE_CLASS}]*([+-]?[0-9]+)")
_NUMBER_LITERAL = re.compile(
    r"[+-]?(?:Infinity|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"
)
_BASE_LITERAL = re.compile(r"0(?:x[0-9a-f]+|b[01]+|o[0-7]+)", re.IGNORECASE)
_SURROGATE = re.compile(r"[\ud800-\udfff]")


def js_optional_decimal_prefix(value: str) -> int | None:
    """Read the signed decimal prefix of a JavaScript query value."""
    match = _DECIMAL_PREFIX.match(value)
    return int(match[1][:300]) if match else None


def js_decimal_prefix(value: str, default: int = 0) -> int:
    parsed = js_optional_decimal_prefix(value)
    return default if parsed is None else parsed


def js_trim(value: str) -> str:
    """Trim the whitespace accepted by JavaScript string methods."""
    return _EDGE_SPACE.sub("", value)


def utf16_prefix(value: str, length: int) -> str:
    """Slice a string to the same number of UTF-16 units as JavaScript."""
    return value.encode("utf-16-le", "surrogatepass")[: length * 2].decode(
        "utf-16-le", "surrogatepass"
    )


def js_string(value: object) -> str:
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)):
        return ",".join(
            "" if item is None or item is UNDEFINED else js_string(item)
            for item in value
        )
    if type(value) is int:
        return str(value)
    if type(value) is float:
        if isnan(value):
            return "NaN"
        if value in (float("inf"), float("-inf")):
            return "Infinity" if value > 0 else "-Infinity"
        if value == 0:
            return "0"
        if 1e-6 <= abs(value) < 1e21:
            return format(Decimal(str(value)).normalize(), "f")
        return str(value).replace("e-0", "e-")
    return "[object Object]"


def js_number(value: object) -> float:
    """Coerce a JSON-compatible value using JavaScript Number semantics."""
    if value is None:
        return 0
    if isinstance(value, (bool, int, float)):
        try:
            return float(value)
        except OverflowError:
            return float("-inf") if value < 0 else float("inf")
    if value is UNDEFINED or isinstance(value, dict):
        return float("nan")
    text = js_trim(js_string(value))
    if not text:
        return 0
    if _NUMBER_LITERAL.fullmatch(text):
        return float(text)
    if _BASE_LITERAL.fullmatch(text):
        try:
            return float(int(text, 0))
        except OverflowError:
            return float("inf")
    return float("nan")


def js_object_keys(value: Mapping[str, object]) -> list[str]:
    """Enumerate object keys in the order used by JavaScript."""
    indices, named = [], []
    for key in value:
        if (
            key.isascii()
            and key.isdecimal()
            and len(key) <= 10
            and key == str(int(key))
            and int(key) < 2**32 - 1
        ):
            indices.append(key)
        else:
            named.append(key)
    return [*sorted(indices, key=int), *named]


def js_json_stringify(value: object) -> str:
    """Render JSON-compatible data with JavaScript's wire and numeric spelling."""
    if value is None or isinstance(value, bool):
        return js_string(value)
    if isinstance(value, str):
        if _SURROGATE.search(value):
            value = value.encode("utf-16-le", "surrogatepass").decode(
                "utf-16-le", "surrogatepass"
            )
        return _SURROGATE.sub(
            lambda match: f"\\u{ord(match[0]):04x}",
            json.dumps(value, ensure_ascii=False),
        )
    if isinstance(value, int) and abs(value) <= 2**53:
        return str(value)
    if isinstance(value, (int, float)):
        number = js_number(value)
        return js_string(number) if isfinite(number) else "null"
    if isinstance(value, (tuple, list)):
        return "[" + ",".join(map(js_json_stringify, value)) + "]"
    if isinstance(value, Mapping) and all(isinstance(key, str) for key in value):
        fields = (
            f"{js_json_stringify(key)}:{js_json_stringify(value[key])}"
            for key in js_object_keys(value)
        )
        return "{" + ",".join(fields) + "}"
    raise TypeError(f"Unsupported JSON value type {type(value).__name__}")
