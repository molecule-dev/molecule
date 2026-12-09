"""Interpret workflow conditions using literals, context paths, and operators."""

import json
import operator
import re
from math import isnan

from quickjs import Context, JSException

from molecule_api.js_values import UNDEFINED, js_json_stringify, js_number, js_string

BLOCKED_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_SPACE = re.compile(r"[ \t\n\r]+")
_TOKEN = re.compile(
    r"(?P<number>[0-9][0-9.]*)|(?P<string>'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\")|"
    r"(?P<name>[A-Za-z_][A-Za-z_0-9]*)|(?P<op>===|!==|==|!=|>=|<=|&&|\|\||[<>!().\[\]$-])",
    re.DOTALL,
)
_ESCAPE = re.compile(r"\\(.)", re.DOTALL)
_PRECEDENCE = {
    "||": 1,
    "&&": 2,
    "===": 3,
    "!==": 3,
    "==": 3,
    "!=": 3,
    ">=": 4,
    "<=": 4,
    ">": 4,
    "<": 4,
}
_RELATIONAL = {">=": operator.ge, "<=": operator.le, ">": operator.gt, "<": operator.lt}
_VALUES = {"null": None, "true": True, "false": False, "undefined": UNDEFINED}
_ESCAPES = {"n": "\n", "t": "\t", "r": "\r"}


def _tokens(expression: str) -> list[tuple[str, str]]:
    tokens = []
    position = 0
    while position < len(expression):
        if gap := _SPACE.match(expression, position):
            position = gap.end()
            continue
        token = _TOKEN.match(expression, position)
        if token is None or token.lastgroup is None:
            raise ValueError("Invalid workflow expression token")
        tokens.append((token.lastgroup, token.group()))
        position = token.end()
    return tokens


def js_truthy(value: object) -> bool:
    if value is None or value is UNDEFINED or value is False:
        return False
    if isinstance(value, str):
        return len(value) > 0
    if type(value) is int:
        return value != 0
    if type(value) is float:
        return value != 0 and not isnan(value)
    return True


def safe_member(value: object, name: str) -> object:
    if name in BLOCKED_KEYS:
        return UNDEFINED
    if isinstance(value, dict):
        return value.get(name, UNDEFINED)
    if isinstance(value, (list, tuple, str)):
        if isinstance(value, str):
            raw = value.encode("utf-16-le", errors="surrogatepass")
            if name == "length":
                return len(raw) // 2
            if re.fullmatch(r"0|[1-9][0-9]{0,15}", name) and (
                index := int(name) * 2
            ) < len(raw):
                return raw[index : index + 2].decode(
                    "utf-16-le", errors="surrogatepass"
                )
        elif name == "length":
            return len(value)
        elif re.fullmatch(r"0|[1-9][0-9]{0,15}", name) and (index := int(name)) < len(
            value
        ):
            return value[index]
    return UNDEFINED


def _js_type(value: object) -> str:
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if type(value) is bool:
        return "boolean"
    if type(value) in (int, float):
        return "number"
    if isinstance(value, str):
        return "string"
    return "object"


def _strict_equal(left: object, right: object) -> bool:
    kind = _js_type(left)
    if kind != _js_type(right):
        return False
    if kind == "number":
        return js_number(left) == js_number(right)
    if kind in ("object", "null", "undefined"):
        return left is right
    return left == right


def _loose_equal(left: object, right: object) -> bool:
    a, b = _js_type(left), _js_type(right)
    if a == b:
        return _strict_equal(left, right)
    if a in ("null", "undefined") or b in ("null", "undefined"):
        return a in ("null", "undefined") and b in ("null", "undefined")
    if a == "boolean":
        return _loose_equal(js_number(left), right)
    if b == "boolean":
        return _loose_equal(left, js_number(right))
    if a == "object":
        return _loose_equal(js_string(left), right)
    if b == "object":
        return _loose_equal(left, js_string(right))
    return js_number(left) == js_number(right)


def _operate(operation: str, left: object, right: object) -> object:
    if operation == "||":
        return left if js_truthy(left) else right
    if operation == "&&":
        return right if js_truthy(left) else left
    if operation in ("===", "!==", "==", "!="):
        equal = (
            _strict_equal(left, right)
            if len(operation) == 3
            else _loose_equal(left, right)
        )
        return not equal if operation.startswith("!") else equal
    a = js_string(left) if _js_type(left) == "object" else left
    b = js_string(right) if _js_type(right) == "object" else right
    if isinstance(a, str) and isinstance(b, str):
        return _RELATIONAL[operation](
            a.encode("utf-16-be", errors="surrogatepass"),
            b.encode("utf-16-be", errors="surrogatepass"),
        )
    return _RELATIONAL[operation](js_number(a), js_number(b))


class _Condition:
    def __init__(
        self, tokens: list[tuple[str, str]], context: dict[str, object]
    ) -> None:
        self.tokens, self.context = tokens, context
        self.position = 0

    def _peek(self) -> tuple[str, str]:
        return (
            self.tokens[self.position]
            if self.position < len(self.tokens)
            else ("end", "")
        )

    def _take(self, expected: str) -> bool:
        if self._peek() == ("op", expected):
            self.position += 1
            return True
        return False

    def _expect(self, expected: str) -> None:
        if not self._take(expected):
            raise ValueError("Invalid workflow expression grouping")

    def expression(self, precedence: int = 1) -> object:
        left = self._primary()
        while True:
            kind, operation = self._peek()
            level = _PRECEDENCE.get(operation, 0)
            if kind != "op" or level < precedence:
                return left
            self.position += 1
            left = _operate(operation, left, self.expression(level + 1))

    def _primary(self) -> object:
        if self._take("!"):
            return not js_truthy(self._primary())
        if self._take("-"):
            return -js_number(self._primary())
        if self._take("("):
            result = self.expression()
            self._expect(")")
            return result
        if self._take("$"):
            return self._path()
        kind, value = self._peek()
        self.position += 1
        if kind == "number":
            return js_number(value)
        if kind == "string":
            return _ESCAPE.sub(
                lambda match: _ESCAPES.get(match[1], match[1]), value[1:-1]
            )
        if kind == "name" and value in _VALUES:
            return _VALUES[value]
        raise ValueError("Invalid workflow expression value")

    def _path(self) -> object:
        target: object = self.context
        while True:
            if self._take("."):
                kind, name = self._peek()
                if kind != "name":
                    raise ValueError("Invalid workflow member name")
                self.position += 1
            elif self._take("["):
                name = js_string(self.expression())
                self._expect("]")
            else:
                return target
            target = safe_member(target, name)


def safe_evaluate_condition(expression: str, context: dict[str, object]) -> bool:
    try:
        condition = _Condition(_tokens(expression), context)
        value = condition.expression()
        return condition.position == len(condition.tokens) and js_truthy(value)
    except (ValueError, OverflowError, RecursionError):
        return False


def unsafe_evaluate_condition(expression: str, context: dict[str, object]) -> bool:
    """Evaluate a trusted legacy condition in a bounded ECMAScript context."""
    javascript = Context()
    javascript.set_memory_limit(16 * 1024 * 1024)
    javascript.set_max_stack_size(512 * 1024)
    javascript.set_time_limit(0.25)
    try:
        encoded_context = js_json_stringify(context)
        evaluate = javascript.eval(
            """(source, encoded) => {
                const state = JSON.parse(encoded);
                const stringify = JSON.stringify;
                let passed = false;
                try { passed = !!new Function("$", "return (" + source + ")")(state); }
                catch (error) { passed = false; }
                return stringify([passed, state]);
            }"""
        )
        passed, updated = json.loads(evaluate(expression, encoded_context))
    except (JSException, OverflowError, RecursionError, TypeError, ValueError):
        return False
    original = json.loads(encoded_context)
    if isinstance(updated, dict):
        for key in original.keys() - updated.keys():
            context.pop(key, None)
        for key, value in updated.items():
            if key not in BLOCKED_KEYS and (
                key not in original
                or js_json_stringify(value) != js_json_stringify(original[key])
            ):
                context[key] = value
    return passed
