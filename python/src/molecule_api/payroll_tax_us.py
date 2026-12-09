"""US withholding estimates with Molecule's 2024 and 2025 tax tables."""

from collections.abc import Callable, Sequence
from datetime import date
from itertools import pairwise
from math import floor
from typing import Literal, NotRequired, TypedDict, TypeGuard

type TaxYear = Literal[2024, 2025]
type FilingStatus = Literal[
    "single", "married-jointly", "married-separately", "head-of-household"
]
type PayPeriod = Literal["weekly", "biweekly", "semimonthly", "monthly", "annual"]
type StateCalculator = Callable[[PayrollTaxInput], int | float]
SUPPORTED_TAX_YEARS = (2024, 2025)
PERIODS_PER_YEAR: dict[PayPeriod, int] = {
    "weekly": 52,
    "biweekly": 26,
    "semimonthly": 24,
    "monthly": 12,
    "annual": 1,
}


class PreTaxDeductions(TypedDict, total=False):
    retirement401k: int
    healthPremium: int


class PayrollTaxInput(TypedDict):
    grossCents: int
    filingStatus: FilingStatus
    payPeriod: PayPeriod
    ytdCents: int
    year: NotRequired[int]
    state: NotRequired[str]
    stateAllowances: NotRequired[int]
    preTax: NotRequired[PreTaxDeductions]


class PayrollTaxResult(TypedDict):
    federalCents: int
    ficaCents: int
    medicareCents: int
    additionalMedicareCents: int
    stateCents: int
    netCents: int
    preTaxCents: int
    taxCents: int


class TaxBracket(TypedDict):
    thresholdCents: int
    rate: float


def _table(thresholds: Sequence[int], rates: Sequence[float]) -> list[TaxBracket]:
    return [
        {"thresholdCents": dollars * 100, "rate": rate}
        for dollars, rate in zip(thresholds, rates, strict=True)
    ]


def _filing_statuses[T](single: T, jointly: T, household: T) -> dict[FilingStatus, T]:
    return {
        "single": single,
        "married-jointly": jointly,
        "married-separately": single,
        "head-of-household": household,
    }


_FEDERAL_RATES = (0, 0.10, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37)


def _federal_table(
    single: Sequence[int], jointly: Sequence[int], household: Sequence[int]
) -> dict[FilingStatus, list[TaxBracket]]:
    return {
        "single": _table(single, _FEDERAL_RATES),
        "married-jointly": _table(jointly, _FEDERAL_RATES),
        "married-separately": _table(single, _FEDERAL_RATES),
        "head-of-household": _table(household, _FEDERAL_RATES),
    }


FEDERAL_BRACKETS: dict[TaxYear, dict[FilingStatus, list[TaxBracket]]] = {
    2024: _federal_table(
        (0, 6000, 17600, 53150, 106525, 197950, 249725, 615350),
        (0, 16300, 39500, 110600, 217350, 400200, 503750, 747500),
        (0, 13300, 29850, 76400, 113800, 205250, 257000, 622650),
    ),
    2025: _federal_table(
        (0, 6400, 18325, 54875, 109750, 203700, 256925, 632750),
        (0, 17100, 40950, 114050, 223800, 411700, 518150, 768700),
        (0, 13900, 30900, 78750, 117250, 211200, 264400, 640250),
    ),
}
FEDERAL_STANDARD_DEDUCTION: dict[TaxYear, dict[FilingStatus, int]] = {
    2024: _filing_statuses(1_460_000, 2_920_000, 2_190_000),
    2025: _filing_statuses(1_500_000, 3_000_000, 2_250_000),
}
_SS_WAGE_BASE_CENTS: dict[TaxYear, int] = {2024: 16_860_000, 2025: 17_610_000}
_EMPLOYER_MEDICARE_THRESHOLD = 20_000_000
ADDITIONAL_MEDICARE_FILING_THRESHOLD_CENTS: dict[FilingStatus, int] = {
    "single": 20_000_000,
    "married-jointly": 25_000_000,
    "married-separately": 12_500_000,
    "head-of-household": 20_000_000,
}

_CA_RATES = (0.011, 0.022, 0.044, 0.066, 0.088, 0.1023, 0.1133, 0.1243, 0.1353, 0.1463)
_CA_SINGLE = _table(
    (0, 11257, 26691, 42127, 58485, 73926, 377252, 452704, 754504, 1259173), _CA_RATES
)
_CA_JOINT = _table(
    (0, 22514, 53382, 84254, 116970, 147852, 754504, 905408, 1509008, 2518346),
    _CA_RATES,
)
_CA_DEDUCTIONS = _filing_statuses(554_000, 1_108_000, 1_108_000)
_NY_RATES = (0.04, 0.045, 0.0525, 0.055, 0.06, 0.0685, 0.0965, 0.103, 0.109)
_NY_SINGLE = _table(
    (0, 8500, 11700, 13900, 80650, 215400, 1077550, 5000000, 25000000), _NY_RATES
)
_NY_JOINT = _table(
    (0, 17150, 23600, 27900, 161550, 323200, 2155350, 5000000, 25000000), _NY_RATES
)


def is_supported_tax_year(year: int) -> TypeGuard[TaxYear]:
    return year in SUPPORTED_TAX_YEARS


def resolve_tax_year(year: int | None = None) -> TaxYear:
    resolved = date.today().year if year is None else year
    if not is_supported_tax_year(resolved):
        years = ", ".join(map(str, SUPPORTED_TAX_YEARS))
        raise ValueError(
            f"@molecule/api-payroll-tax-us: no tax tables for {resolved}. Supported years are {years}."
        )
    return resolved


def _round_cents(value: float) -> int:
    whole = floor(value)
    return whole + (value - whole >= 0.5)


def annualise(wage_cents: int, period: PayPeriod) -> int:
    return wage_cents * PERIODS_PER_YEAR[period]


def apply_brackets(taxable_annual_cents: int, brackets: Sequence[TaxBracket]) -> float:
    if taxable_annual_cents <= 0 or not brackets:
        return 0.0
    tax = 0.0
    for current, following in pairwise(brackets):
        threshold = current["thresholdCents"]
        if taxable_annual_cents <= threshold:
            return tax
        upper = min(taxable_annual_cents, following["thresholdCents"])
        tax += max(0, upper - threshold) * current["rate"]
    last = brackets[-1]
    return tax + max(0, taxable_annual_cents - last["thresholdCents"]) * last["rate"]


def calculate_federal(
    taxable_cents: int,
    filing_status: FilingStatus,
    period: PayPeriod,
    year: int | None = None,
) -> int:
    resolved = resolve_tax_year(year)
    annual = annualise(taxable_cents, period)
    tax = apply_brackets(annual, FEDERAL_BRACKETS[resolved][filing_status])
    return max(0, _round_cents(tax / PERIODS_PER_YEAR[period]))


def calculate_social_security(
    wage_cents: int, ytd_cents: int, year: int | None = None
) -> int:
    base = _SS_WAGE_BASE_CENTS[resolve_tax_year(year)]
    return _round_cents(max(0, min(wage_cents, base - ytd_cents)) * 0.062)


def calculate_medicare(wage_cents: int) -> int:
    return _round_cents(max(0, wage_cents) * 0.0145)


def calculate_additional_medicare(wage_cents: int, ytd_cents: int) -> int:
    taxable = min(wage_cents, ytd_cents + wage_cents - _EMPLOYER_MEDICARE_THRESHOLD)
    return _round_cents(max(0, taxable) * 0.009)


def state_taxable_wage_cents(paycheck: PayrollTaxInput) -> int:
    deductions = paycheck.get("preTax", {})
    return max(
        0,
        paycheck["grossCents"]
        - deductions.get("retirement401k", 0)
        - deductions.get("healthPremium", 0),
    )


def _california(paycheck: PayrollTaxInput) -> int:
    status, period = paycheck["filingStatus"], paycheck["payPeriod"]
    annual = max(
        0,
        annualise(state_taxable_wage_cents(paycheck), period) - _CA_DEDUCTIONS[status],
    )
    tax = apply_brackets(
        annual, _CA_JOINT if status == "married-jointly" else _CA_SINGLE
    )
    return _round_cents(tax / PERIODS_PER_YEAR[period])


def _new_york(paycheck: PayrollTaxInput) -> int:
    period = paycheck["payPeriod"]
    annual = annualise(state_taxable_wage_cents(paycheck), period)
    brackets = (
        _NY_JOINT if paycheck["filingStatus"] == "married-jointly" else _NY_SINGLE
    )
    return _round_cents(apply_brackets(annual, brackets) / PERIODS_PER_YEAR[period])


def _illinois(paycheck: PayrollTaxInput) -> int:
    period = paycheck["payPeriod"]
    annual = annualise(state_taxable_wage_cents(paycheck), period)
    exemption = max(0, paycheck.get("stateAllowances", 0)) * 277_500
    return _round_cents(max(0, annual - exemption) * 0.0495 / PERIODS_PER_YEAR[period])


def _massachusetts(paycheck: PayrollTaxInput) -> int:
    return _round_cents(state_taxable_wage_cents(paycheck) * 0.05)


def _no_tax(_paycheck: PayrollTaxInput) -> int:
    return 0


_state_calculators: dict[str, StateCalculator] = {
    "CA": _california,
    "NY": _new_york,
    "IL": _illinois,
    "MA": _massachusetts,
    "TX": _no_tax,
    "FL": _no_tax,
}


def get_state_calculator(state: str) -> StateCalculator | None:
    return _state_calculators.get(state.upper())


def register_state_calculator(state: str, calculate: StateCalculator) -> None:
    _state_calculators[state.upper()] = calculate


def unregister_state_calculator(state: str) -> None:
    _state_calculators.pop(state.upper(), None)


def calculate_state(paycheck: PayrollTaxInput) -> int:
    state = paycheck.get("state")
    calculate = get_state_calculator(state) if state else None
    return max(0, _round_cents(calculate(paycheck))) if calculate else 0


def calculate_payroll_tax(paycheck: PayrollTaxInput) -> PayrollTaxResult:
    year = resolve_tax_year(paycheck.get("year"))
    gross, ytd = paycheck["grossCents"], paycheck["ytdCents"]
    deductions = paycheck.get("preTax", {})
    health = max(0, deductions.get("healthPremium", 0))
    pre_tax = max(0, deductions.get("retirement401k", 0)) + health
    federal_wages, fica_wages = max(0, gross - pre_tax), max(0, gross - health)
    federal = calculate_federal(
        federal_wages, paycheck["filingStatus"], paycheck["payPeriod"], year
    )
    fica = calculate_social_security(fica_wages, ytd, year)
    medicare = calculate_medicare(fica_wages)
    additional = calculate_additional_medicare(fica_wages, ytd)
    state = calculate_state(paycheck)
    taxes = federal + fica + medicare + additional + state
    return {
        "federalCents": federal,
        "ficaCents": fica,
        "medicareCents": medicare,
        "additionalMedicareCents": additional,
        "stateCents": state,
        "preTaxCents": pre_tax,
        "taxCents": taxes,
        "netCents": gross - taxes - pre_tax,
    }
