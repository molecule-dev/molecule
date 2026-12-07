"""Spreadsheet formulas, dependency recomputation, and published-client parity."""

import json
import os
import shutil
import subprocess
from datetime import UTC, date, datetime

import pytest

from molecule_api.formula_engine import (
    BUILTIN_FUNCTIONS,
    Sheet,
    collect_references,
    make_error,
    parse_formula,
    to_string_value,
    tokenize,
    topological_sort,
)

_NOW = datetime(2026, 12, 7, 11, 30, tzinfo=UTC)
_CELLS = {"A1": 7, "A2": 3, "A3": 9, "B1": "Apple", "B2": "apricot", "B3": "pear"}
_FORMULAS = [
    "=SUM(A1:A3,TRUE)",
    "AVERAGE(A1:A3)",
    "AVG(A1:A3)",
    "MIN(A3:A1)",
    "MAX(A3:A1)",
    "COUNT(A1:B3,TRUE)",
    "COUNTA(A1:C3)",
    'COUNTIF(B1:B3,"ap*")',
    'SUMIF(B1:B3,"ap*",A1:A3)',
    'IF(A1>4,"yes","no")',
    "AND(A1>1,TRUE)",
    "OR(FALSE,A2=3)",
    "NOT(FALSE)",
    'IFS(FALSE,"no",TRUE,"yes")',
    'SWITCH(A2,3,"three","other")',
    'IFERROR(10/0,"fallback")',
    "ISERROR(#REF!)",
    "ISNUMBER(A1)",
    "ISBLANK(C1)",
    'CONCAT(B1,"/",B2)',
    "CONCATENATE(B1,1)",
    "LEFT(B1,2)",
    "RIGHT(B2,3)",
    "MID(B2,2,3)",
    'LEN("🎧a")',
    'TRIM(" a   b ")',
    "UPPER(B2)",
    "LOWER(B1)",
    'SUBSTITUTE("aa-bb-aa","aa","XX",2)',
    "ROUND(-1.55,1)",
    "ABS(-4)",
    "MOD(-3,2)",
    "POWER(3,4)",
    "SQRT(49)",
    "INT(-1.3)",
    "CEILING(6,5)",
    "FLOOR(9,5)",
    "DATE(2025,13,2)",
    "TODAY()",
    "NOW()",
    "YEAR(DATE(2025,12,1))",
    "MONTH(DATE(25,12,1))",
    "DAY(DATE(2025,12,1))",
    'DATEDIFF(DATE(2021,12,1),DATE(2025,12,2),"D")',
    'DATEDIF(DATE(2021,12,1),DATE(2025,1,2),"M")',
    '="🎧" & "x"',
    '="He said ""yes"""',
    "2^3^2",
    "-2^2",
    "-5%*4",
    "1.5e3+0.01",
    "1e+ + 2",
    "TRUE=1",
    '"Apple"="aPpLe"',
    '"1" > 100',
    "SQRT(-1)",
    "FUTURE(1,2)",
    'IFS(FALSE,"no")',
    "MOD(10,0)",
    "AND(FALSE,#REF!)",
]


def _normalize(value):
    return to_string_value(value) if isinstance(value, date) else value


def test_formula_engine_fixture_and_dependencies():
    sheet = Sheet(num_cols=3, num_rows=4)
    sheet.set_value("A1", 7)
    sheet.set_formula("B1", "=A1*2")
    sheet.set_formula("C1", "=B1+A1")
    assert sheet.get_value("C1") == 21
    assert sheet.get_formula("B1") == "=A1*2"
    sheet.set_formula("A1", "=B1")
    assert all(
        sheet.get_value(ref) == make_error("#CIRC!") for ref in ["A1", "B1", "C1"]
    )
    sheet.set_value("A1", 5)
    assert sheet.get_value("C1") == 15
    sheet.clear("A1")
    assert sheet.get_value("C1") == 0
    sheet.set_formula("A2", "=NOW()", now=lambda: _NOW)
    assert sheet.get_value("A2") == _NOW
    changed = _NOW.replace(hour=12)
    sheet.recompute_all(now=lambda: changed)
    assert sheet.get_value("A2") == changed
    with pytest.raises(ValueError, match="Reference out of bounds"):
        sheet.get_value("D1")
    with pytest.raises(ValueError, match="Unexpected token"):
        parse_formula("=2%%")
    assert collect_references(parse_formula("=SUM($B$2:A1)+$A$1")) == [
        {"col": 0, "row": 0},
        {"col": 1, "row": 0},
        {"col": 0, "row": 1},
        {"col": 1, "row": 1},
        {"col": 0, "row": 0},
    ]
    assert topological_sort({"a": {"b"}, "b": {"a", "c"}}, ["a", "b", "c", "d"]) == (
        ["d"],
        {"a", "b", "c"},
    )


def test_published_typescript_formula_engine():
    reference = os.getenv("MOLECULE_TEST_FORMULA_JS_DIR")
    node = shutil.which("node")
    if not reference or not node:
        pytest.skip("Set the published TypeScript formula engine fixture directory")
    script = """
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const entry = join(process.argv[1], 'node_modules/@molecule/api-formula-engine/dist/index.js');
const { Sheet, tokenize, parseFormula, BUILTIN_FUNCTIONS } = await import(pathToFileURL(entry));
const input = JSON.parse(process.argv[2]);
const sheet = new Sheet();
for (const [key, value] of Object.entries(input.cells)) sheet.setValue(key, value);
const options = { now: () => new Date(input.now) };
const text = input.formulas.map(formula => ({
  tokens: tokenize(formula.startsWith('=') ? formula.slice(1) : formula),
  ast: parseFormula(formula),
  value: sheet.evaluateFormula(formula, options),
}));
console.log(JSON.stringify({ text, builtins: Object.keys(BUILTIN_FUNCTIONS).sort() }));
"""
    expected = json.loads(
        subprocess.check_output(
            [
                node,
                "--input-type=module",
                "-e",
                script,
                reference,
                json.dumps(
                    {"cells": _CELLS, "formulas": _FORMULAS, "now": _NOW.isoformat()}
                ),
            ],
            text=True,
            timeout=20,
        )
    )
    assert expected["builtins"] == sorted(BUILTIN_FUNCTIONS)
    sheet = Sheet()
    for key, value in _CELLS.items():
        sheet.set_value(key, value)
    for formula, check in zip(_FORMULAS, expected["text"], strict=True):
        assert tokenize(formula.removeprefix("=")) == check["tokens"], formula
        assert parse_formula(formula) == check["ast"], formula
        assert (
            _normalize(sheet.evaluate_formula(formula, now=lambda: _NOW))
            == check["value"]
        ), formula
