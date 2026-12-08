//! Per-paycheck US employee withholding with explicit, supported tax years.

mod state;
mod tables;

use chrono::{Datelike, Local};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use state::{
    StateCalculator, calculate_state, get_state_calculator, register_state_calculator,
    state_taxable_wage_cents, unregister_state_calculator,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FilingStatus {
    Single,
    MarriedJointly,
    MarriedSeparately,
    HeadOfHousehold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PayPeriod {
    Weekly,
    Biweekly,
    Semimonthly,
    Monthly,
    Annual,
}

impl PayPeriod {
    pub const fn periods_per_year(self) -> i64 {
        match self {
            Self::Weekly => 52,
            Self::Biweekly => 26,
            Self::Semimonthly => 24,
            Self::Monthly => 12,
            Self::Annual => 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreTaxDeductions {
    pub retirement401k: i64,
    pub health_premium: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollTaxInput {
    pub gross_cents: i64,
    pub filing_status: FilingStatus,
    pub pay_period: PayPeriod,
    pub ytd_cents: i64,
    pub state: Option<String>,
    pub state_allowances: Option<i64>,
    pub pre_tax: Option<PreTaxDeductions>,
    pub year: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollTaxResult {
    pub federal_cents: i64,
    pub fica_cents: i64,
    pub medicare_cents: i64,
    pub additional_medicare_cents: i64,
    pub state_cents: i64,
    pub pre_tax_cents: i64,
    pub tax_cents: i64,
    pub net_cents: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxBracket {
    pub threshold_cents: i64,
    pub rate: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaxYear {
    Y2024,
    Y2025,
}

pub const SUPPORTED_TAX_YEARS: [i32; 2] = [2024, 2025];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("@molecule/api-payroll-tax-us: no tax tables for {0}; supported: 2024, 2025")]
pub struct UnsupportedTaxYear(pub i32);

pub fn is_supported_tax_year(year: i32) -> bool {
    SUPPORTED_TAX_YEARS.contains(&year)
}

pub fn resolve_tax_year(year: Option<i32>) -> Result<TaxYear, UnsupportedTaxYear> {
    match year.unwrap_or_else(|| Local::now().year()) {
        2024 => Ok(TaxYear::Y2024),
        2025 => Ok(TaxYear::Y2025),
        year => Err(UnsupportedTaxYear(year)),
    }
}

pub const fn federal_brackets(year: TaxYear, status: FilingStatus) -> &'static [TaxBracket] {
    use FilingStatus::*;
    use TaxYear::*;
    match (year, status) {
        (Y2024, Single | MarriedSeparately) => &tables::FEDERAL_2024_SINGLE,
        (Y2024, MarriedJointly) => &tables::FEDERAL_2024_JOINT,
        (Y2024, HeadOfHousehold) => &tables::FEDERAL_2024_HEAD,
        (Y2025, Single | MarriedSeparately) => &tables::FEDERAL_2025_SINGLE,
        (Y2025, MarriedJointly) => &tables::FEDERAL_2025_JOINT,
        (Y2025, HeadOfHousehold) => &tables::FEDERAL_2025_HEAD,
    }
}

pub const fn federal_standard_deduction(year: TaxYear, status: FilingStatus) -> i64 {
    use FilingStatus::*;
    use TaxYear::*;
    match (year, status) {
        (Y2024, Single | MarriedSeparately) => 1_460_000,
        (Y2024, MarriedJointly) => 2_920_000,
        (Y2024, HeadOfHousehold) => 2_190_000,
        (Y2025, Single | MarriedSeparately) => 1_500_000,
        (Y2025, MarriedJointly) => 3_000_000,
        (Y2025, HeadOfHousehold) => 2_250_000,
    }
}

pub const fn annualise(wage_cents: i64, period: PayPeriod) -> i64 {
    wage_cents.saturating_mul(period.periods_per_year())
}

pub fn apply_brackets(taxable_annual_cents: i64, brackets: &[TaxBracket]) -> f64 {
    let mut tax = 0.0;
    for (index, current) in brackets.iter().enumerate() {
        if taxable_annual_cents <= current.threshold_cents {
            break;
        }
        let upper = brackets
            .get(index + 1)
            .map_or(taxable_annual_cents, |next| {
                taxable_annual_cents.min(next.threshold_cents)
            });
        let slice = upper.saturating_sub(current.threshold_cents);
        if slice > 0 {
            tax += slice as f64 * current.rate;
        }
    }
    tax
}

fn round_withholding(cents: f64) -> i64 {
    cents.round().max(0.0) as i64
}

pub fn calculate_federal(
    taxable_cents: i64,
    filing_status: FilingStatus,
    period: PayPeriod,
    year: Option<i32>,
) -> Result<i64, UnsupportedTaxYear> {
    let year = resolve_tax_year(year)?;
    Ok(federal(taxable_cents, filing_status, period, year))
}

fn federal(taxable_cents: i64, status: FilingStatus, period: PayPeriod, year: TaxYear) -> i64 {
    let tax = apply_brackets(
        annualise(taxable_cents, period),
        federal_brackets(year, status),
    );
    round_withholding(tax / period.periods_per_year() as f64)
}

pub const ADDITIONAL_MEDICARE_EMPLOYER_THRESHOLD_CENTS: i64 = 20_000_000;

pub const fn additional_medicare_filing_threshold_cents(status: FilingStatus) -> i64 {
    match status {
        FilingStatus::Single | FilingStatus::HeadOfHousehold => 20_000_000,
        FilingStatus::MarriedJointly => 25_000_000,
        FilingStatus::MarriedSeparately => 12_500_000,
    }
}

pub fn calculate_social_security(
    fica_wage_cents: i64,
    ytd_cents: i64,
    year: Option<i32>,
) -> Result<i64, UnsupportedTaxYear> {
    Ok(social_security(
        fica_wage_cents,
        ytd_cents,
        resolve_tax_year(year)?,
    ))
}

fn social_security(fica_wage_cents: i64, ytd_cents: i64, year: TaxYear) -> i64 {
    let cap: i64 = match year {
        TaxYear::Y2024 => 16_860_000,
        TaxYear::Y2025 => 17_610_000,
    };
    let taxable = fica_wage_cents.min(cap.saturating_sub(ytd_cents)).max(0);
    round_withholding(taxable as f64 * 0.062)
}

pub fn calculate_medicare(fica_wage_cents: i64) -> i64 {
    round_withholding(fica_wage_cents.max(0) as f64 * 0.0145)
}

pub fn calculate_additional_medicare(fica_wage_cents: i64, ytd_cents: i64) -> i64 {
    let above_threshold = ytd_cents
        .saturating_add(fica_wage_cents)
        .saturating_sub(ADDITIONAL_MEDICARE_EMPLOYER_THRESHOLD_CENTS);
    let taxable = fica_wage_cents.min(above_threshold).max(0);
    round_withholding(taxable as f64 * 0.009)
}

pub fn calculate_payroll_tax(
    input: &PayrollTaxInput,
) -> Result<PayrollTaxResult, UnsupportedTaxYear> {
    let year = resolve_tax_year(input.year)?;
    let deductions = input.pre_tax.unwrap_or_default();
    let retirement = deductions.retirement401k.max(0);
    let health = deductions.health_premium.max(0);
    let pre_tax_cents = retirement.saturating_add(health);
    let federal_wages = input.gross_cents.saturating_sub(pre_tax_cents).max(0);
    let fica_wages = input.gross_cents.saturating_sub(health).max(0);
    let federal_cents = federal(federal_wages, input.filing_status, input.pay_period, year);
    let fica_cents = social_security(fica_wages, input.ytd_cents, year);
    let medicare_cents = calculate_medicare(fica_wages);
    let additional_medicare_cents = calculate_additional_medicare(fica_wages, input.ytd_cents);
    let state_cents = calculate_state(input);
    let tax_cents = [
        federal_cents,
        fica_cents,
        medicare_cents,
        additional_medicare_cents,
        state_cents,
    ]
    .into_iter()
    .fold(0, i64::saturating_add);
    Ok(PayrollTaxResult {
        federal_cents,
        fica_cents,
        medicare_cents,
        additional_medicare_cents,
        state_cents,
        pre_tax_cents,
        tax_cents,
        net_cents: input
            .gross_cents
            .saturating_sub(tax_cents)
            .saturating_sub(pre_tax_cents),
    })
}
