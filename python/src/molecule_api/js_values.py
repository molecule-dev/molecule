"""String coercion for values shared with JavaScript contracts."""

from decimal import Decimal
from math import isnan

UNDEFINED = object()
JS_SPACE_CLASS = (
    "\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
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
