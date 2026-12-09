"""Spreadsheet formula evaluation and incremental recomputation."""

import operator
from collections import deque
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime

from molecule_api.formula_functions import (
    BUILTIN_FUNCTIONS,
    COMPARISONS,
    Clock,
    FormulaArg,
    power,
)
from molecule_api.formula_syntax import (
    AstNode,
    CellCoord,
    CellRange,
    column_index_to_letters,
    column_letters_to_index,
    coord_key,
    format_cell_reference,
    iterate_range,
    parse_cell_range,
    parse_cell_reference,
    parse_formula,
    tokenize,
)
from molecule_api.formula_values import (
    CellValue,
    FormulaError,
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

__all__ = [
    "BUILTIN_FUNCTIONS",
    "AstNode",
    "CellCoord",
    "CellRange",
    "CellValue",
    "FormulaError",
    "ResolveCell",
    "Sheet",
    "collect_references",
    "column_index_to_letters",
    "column_letters_to_index",
    "compare_values",
    "coord_key",
    "date_to_serial",
    "evaluate",
    "first_error",
    "format_cell_reference",
    "is_error",
    "iterate_range",
    "make_error",
    "parse_cell_range",
    "parse_cell_reference",
    "parse_formula",
    "ref_of",
    "serial_to_date",
    "to_boolean",
    "to_number",
    "to_string_value",
    "tokenize",
    "topological_sort",
]

type ResolveCell = Callable[[CellCoord], CellValue]

_ARITHMETIC: dict[str, Callable[[float, float], float]] = {
    "+": operator.add,
    "-": operator.sub,
    "*": operator.mul,
    "/": operator.truediv,
}


def _binary(op: str, left: CellValue, right: CellValue) -> CellValue:
    if is_error(left):
        return left
    if is_error(right):
        return right
    if op == "&":
        a = to_string_value(left)
        if is_error(a):
            return a
        b = to_string_value(right)
        return b if is_error(b) else a + b
    if op in COMPARISONS:
        comparison = compare_values(left, right)
        return comparison if is_error(comparison) else COMPARISONS[op](comparison, 0)
    value = to_number(left)
    if is_error(value):
        return value
    other = to_number(right)
    if is_error(other):
        return other
    if op == "^":
        return power(value, other)
    if op == "/" and other == 0:
        return make_error("#DIV/0!")
    evaluate_op = _ARITHMETIC.get(op)
    return (
        make_error("#VALUE!", f"Unknown operator: {op}")
        if evaluate_op is None
        else evaluate_op(value, other)
    )


def _now() -> datetime:
    return datetime.now(UTC)


def evaluate(
    node: AstNode, resolve_cell: ResolveCell, *, now: Clock = _now
) -> CellValue:
    """Evaluate an expression against the caller's cell lookup."""

    def walk(tree: AstNode) -> CellValue:
        if (
            tree["kind"] == "number"
            or tree["kind"] == "string"
            or tree["kind"] == "boolean"
        ):
            return tree["value"]
        if tree["kind"] == "errorLiteral":
            return make_error(tree["code"])
        if tree["kind"] == "reference":
            return resolve_cell(tree["coord"])
        if tree["kind"] == "range":
            return resolve_cell(tree["range"]["start"])
        if tree["kind"] == "unary":
            value = to_number(walk(tree["operand"]))
            if is_error(value):
                return value
            return (
                -value
                if tree["op"] == "-"
                else value / 100
                if tree["op"] == "%"
                else value
            )
        if tree["kind"] == "binary":
            return _binary(tree["op"], walk(tree["left"]), walk(tree["right"]))
        function = BUILTIN_FUNCTIONS.get(tree["name"])
        if function is None:
            return make_error("#NAME?", f"Unknown function: {tree['name']}")
        args: list[FormulaArg] = [
            [resolve_cell(coord) for coord in iterate_range(arg["range"])]
            if arg["kind"] == "range"
            else walk(arg)
            for arg in tree["args"]
        ]
        return function(args, now)

    return walk(node)


def collect_references(node: AstNode) -> list[CellCoord]:
    """Collect expression references in evaluation order, including duplicates."""
    pending = [node]
    references: list[CellCoord] = []
    while pending:
        current = pending.pop()
        if current["kind"] == "reference":
            references.append(current["coord"])
        elif current["kind"] == "range":
            references.extend(iterate_range(current["range"]))
        elif current["kind"] == "unary":
            pending.append(current["operand"])
        elif current["kind"] == "binary":
            pending.extend((current["right"], current["left"]))
        elif current["kind"] == "call":
            pending.extend(reversed(current["args"]))
    return references


def topological_sort(
    dependents: Mapping[str, Collection[str]], keys: Iterable[str]
) -> tuple[list[str], set[str]]:
    """Sort dependencies first and return cells involved in or blocked by cycles."""
    degrees = dict.fromkeys(keys, 0)
    for source in degrees:
        for target in dependents.get(source, ()):
            if target in degrees:
                degrees[target] += 1
    ready = deque(key for key, degree in degrees.items() if degree == 0)
    order = []
    while ready:
        source = ready.popleft()
        order.append(source)
        for target in dependents.get(source, ()):
            if target in degrees:
                degrees[target] -= 1
                if degrees[target] == 0:
                    ready.append(target)
    return order, {key for key, degree in degrees.items() if degree}


@dataclass
class _Cell:
    value: CellValue
    formula: str | None = None
    ast: AstNode | None = None
    precedents: set[str] = field(default_factory=set)


class Sheet:
    """Store literals and formulas and recompute their affected dependents."""

    def __init__(self, *, num_cols: int = 16_384, num_rows: int = 1_048_576) -> None:
        self.num_cols = num_cols
        self.num_rows = num_rows
        self._cells: dict[str, _Cell] = {}
        self._dependents: dict[str, dict[str, None]] = {}

    def _key(self, ref: str) -> str:
        coord = parse_cell_reference(ref)
        if coord is None:
            raise ValueError(f"Invalid cell reference: {ref}")
        if coord["col"] >= self.num_cols or coord["row"] >= self.num_rows:
            raise ValueError(f"Reference out of bounds: {ref}")
        return coord_key(coord)

    def _resolve(self, coord: CellCoord) -> CellValue:
        cell = self._cells.get(coord_key(coord))
        return cell.value if cell else None

    def _remove_edges(self, key: str) -> None:
        if (previous := self._cells.get(key)) is not None:
            for source in previous.precedents:
                outgoing = self._dependents[source]
                outgoing.pop(key)
                if not outgoing:
                    del self._dependents[source]

    def _assign(self, key: str, cell: _Cell, now: Clock) -> None:
        self._remove_edges(key)
        if cell.ast is not None:
            for reference in collect_references(cell.ast):
                source = coord_key(reference)
                cell.precedents.add(source)
                self._dependents.setdefault(source, {})[key] = None
        self._cells[key] = cell
        self._recompute_affected(key, now)

    def _recompute(self, keys: Iterable[str], now: Clock) -> None:
        order, cycle = topological_sort(self._dependents, keys)
        for key in order:
            if (cell := self._cells.get(key)) is not None and cell.ast is not None:
                cell.value = evaluate(cell.ast, self._resolve, now=now)
        for key in cycle:
            if (cell := self._cells.get(key)) is not None:
                cell.value = make_error("#CIRC!")

    def _recompute_affected(self, root: str, now: Clock) -> None:
        marked = {root: None}
        work = [root]
        while work:
            for dependent in self._dependents.get(work.pop(), ()):
                if dependent not in marked:
                    marked[dependent] = None
                    work.append(dependent)
        self._recompute(marked, now)

    def set_value(self, ref: str, value: CellValue, *, now: Clock = _now) -> None:
        self._assign(self._key(ref), _Cell(value), now)

    def set_formula(self, ref: str, formula: str, *, now: Clock = _now) -> None:
        key = self._key(ref)
        try:
            node = parse_formula(formula)
        except (ValueError, RecursionError) as error:
            self._assign(key, _Cell(make_error("#VALUE!", str(error)), formula), now)
        else:
            self._assign(key, _Cell(None, formula, node), now)

    def clear(self, ref: str, *, now: Clock = _now) -> None:
        key = self._key(ref)
        self._remove_edges(key)
        self._cells.pop(key, None)
        self._recompute_affected(key, now)

    def get_value(self, ref: str) -> CellValue:
        cell = self._cells.get(self._key(ref))
        return cell.value if cell else None

    def get_formula(self, ref: str) -> str | None:
        cell = self._cells.get(self._key(ref))
        return cell.formula if cell else None

    def recompute_all(self, *, now: Clock = _now) -> None:
        self._recompute(self._cells, now)

    def evaluate_formula(self, formula: str, *, now: Clock = _now) -> CellValue:
        try:
            node = parse_formula(formula)
        except (ValueError, RecursionError) as error:
            return make_error("#VALUE!", str(error))
        return evaluate(node, self._resolve, now=now)


ref_of = format_cell_reference
