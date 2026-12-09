"""US payroll tax contract and published TypeScript differential checks."""

import json
import os
import shutil
import subprocess
from itertools import product
from pathlib import Path

import pytest

from molecule_api.payroll_tax_us import (
    FEDERAL_BRACKETS,
    FEDERAL_STANDARD_DEDUCTION,
    SUPPORTED_TAX_YEARS,
    calculate_additional_medicare,
    calculate_payroll_tax,
    calculate_social_security,
    calculate_state,
    get_state_calculator,
    register_state_calculator,
    resolve_tax_year,
    unregister_state_calculator,
)


def test_payroll_tax_year_caps_and_custom_state():
    assert SUPPORTED_TAX_YEARS == (2024, 2025)
    assert resolve_tax_year(2024) == 2024
    with pytest.raises(ValueError, match=r"no tax tables for 2026.*2024, 2025"):
        resolve_tax_year(2026)
    assert calculate_social_security(20_000, 17_605_000, 2025) == 310
    assert calculate_social_security(20_000, 17_605_000, 2024) == 0
    assert calculate_additional_medicare(50_000, 19_980_000) == 270
    paycheck = {
        "grossCents": 500_000,
        "filingStatus": "single",
        "payPeriod": "biweekly",
        "ytdCents": 0,
        "state": "or",
        "year": 2025,
        "preTax": {"retirement401k": 25_000, "healthPremium": 10_000},
    }
    assert calculate_state(paycheck) == 0
    register_state_calculator("OR", lambda _paycheck: 457.5)
    try:
        assert get_state_calculator("or") is not None
        result = calculate_payroll_tax(paycheck)
        assert result["stateCents"] == 458
        assert result["ficaCents"] == 30_380 and result["medicareCents"] == 7105
        assert result["preTaxCents"] == 35_000
        assert (
            result["netCents"] == 500_000 - result["taxCents"] - result["preTaxCents"]
        )
    finally:
        unregister_state_calculator("or")
    assert get_state_calculator("OR") is None


def test_payroll_tax_matches_the_published_typescript_package():
    root, node = os.getenv("MOLECULE_TEST_PAYROLL_JS_DIR"), shutil.which("node")
    if not root or not node:
        pytest.skip("Published TypeScript payroll comparison is opt-in")
    module = Path(
        root, "node_modules/@molecule/api-payroll-tax-us/dist/index.js"
    ).resolve()
    assert module.exists()
    inputs = []
    for year, status, period, state, (gross, ytd, health, retirement) in product(
        SUPPORTED_TAX_YEARS,
        ("single", "married-jointly", "married-separately", "head-of-household"),
        ("weekly", "biweekly", "semimonthly", "monthly", "annual"),
        (None, "CA", "ny", "IL", "MA", "TX", "FL", "WA"),
        (
            (0, 0, 0, 0),
            (9999, 10_000, 50, 500),
            (12_345, 100_000, 1234, -100),
            (500_000, 0, 10_000, 25_000),
            (610_721, 17_605_000, 32_800, 40_000),
            (1_603_129, 19_750_000, 18_300, 33_000),
            (8_444_321, 20_000_000, 19_000, 0),
        ),
    ):
        values = {
            "year": year,
            "filingStatus": status,
            "payPeriod": period,
            "grossCents": gross,
            "ytdCents": ytd,
            "stateAllowances": 2,
            "preTax": {"retirement401k": retirement, "healthPremium": health},
        }
        if state is not None:
            values["state"] = state
        inputs.append(values)
    script = """
import { readFileSync } from 'node:fs'
const source = await import(process.argv[1])
const inputs = JSON.parse(readFileSync(0, 'utf8'))
process.stdout.write(JSON.stringify({
  brackets: source.FEDERAL_BRACKETS,
  deduction: source.FEDERAL_STANDARD_DEDUCTION,
  paychecks: inputs.map(source.calculatePayrollTax),
}))
"""
    result = subprocess.run(
        [node, "--input-type=module", "--eval", script, module.as_uri()],
        input=json.dumps(inputs),
        text=True,
        capture_output=True,
        timeout=25,
        check=True,
    )
    expected = json.loads(result.stdout)
    assert expected["brackets"] == json.loads(json.dumps(FEDERAL_BRACKETS))
    assert expected["deduction"] == json.loads(json.dumps(FEDERAL_STANDARD_DEDUCTION))
    assert [calculate_payroll_tax(paycheck) for paycheck in inputs] == expected[
        "paychecks"
    ]
