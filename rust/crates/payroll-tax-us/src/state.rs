use std::{
    collections::BTreeMap,
    sync::{Arc, LazyLock, RwLock},
};

use crate::{FilingStatus, PayrollTaxInput, annualise, apply_brackets, round_withholding, tables};

pub type StateCalculator = Arc<dyn Fn(&PayrollTaxInput) -> i64 + Send + Sync>;
type BuiltInCalculator = fn(&PayrollTaxInput) -> i64;

static CALCULATORS: LazyLock<RwLock<BTreeMap<String, StateCalculator>>> = LazyLock::new(|| {
    let mut calculators = BTreeMap::new();
    let defaults: [(&str, BuiltInCalculator); 6] = [
        ("CA", california),
        ("NY", new_york),
        ("TX", |_| 0),
        ("FL", |_| 0),
        ("IL", illinois),
        ("MA", massachusetts),
    ];
    for (state, calculator) in defaults {
        calculators.insert(state.to_owned(), Arc::new(calculator) as StateCalculator);
    }
    RwLock::new(calculators)
});

pub fn get_state_calculator(state: &str) -> Option<StateCalculator> {
    CALCULATORS
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&state.to_uppercase())
        .cloned()
}

pub fn register_state_calculator(
    state: &str,
    calculator: impl Fn(&PayrollTaxInput) -> i64 + Send + Sync + 'static,
) {
    let displaced = CALCULATORS
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(state.to_uppercase(), Arc::new(calculator));
    drop(displaced);
}

pub fn unregister_state_calculator(state: &str) {
    let removed = CALCULATORS
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&state.to_uppercase());
    drop(removed);
}

pub fn state_taxable_wage_cents(input: &PayrollTaxInput) -> i64 {
    let deductions = input.pre_tax.unwrap_or_default();
    input
        .gross_cents
        .saturating_sub(
            deductions
                .retirement401k
                .saturating_add(deductions.health_premium),
        )
        .max(0)
}

pub fn calculate_state(input: &PayrollTaxInput) -> i64 {
    input
        .state
        .as_deref()
        .and_then(get_state_calculator)
        .map_or(0, |calculator| calculator(input).max(0))
}

fn california(input: &PayrollTaxInput) -> i64 {
    let standard_deduction = match input.filing_status {
        FilingStatus::Single | FilingStatus::MarriedSeparately => 554_000,
        FilingStatus::MarriedJointly | FilingStatus::HeadOfHousehold => 1_108_000,
    };
    let brackets = if input.filing_status == FilingStatus::MarriedJointly {
        &tables::CA_BRACKETS_MFJ
    } else {
        &tables::CA_BRACKETS_SINGLE
    };
    let annual = annualise(state_taxable_wage_cents(input), input.pay_period);
    let tax = apply_brackets(annual.saturating_sub(standard_deduction), brackets);
    round_withholding(tax / input.pay_period.periods_per_year() as f64)
}

fn new_york(input: &PayrollTaxInput) -> i64 {
    let brackets = if input.filing_status == FilingStatus::MarriedJointly {
        &tables::NY_BRACKETS_MFJ
    } else {
        &tables::NY_BRACKETS_SINGLE
    };
    let annual = annualise(state_taxable_wage_cents(input), input.pay_period);
    let tax = apply_brackets(annual, brackets);
    round_withholding(tax / input.pay_period.periods_per_year() as f64)
}

fn illinois(input: &PayrollTaxInput) -> i64 {
    let exemption = input
        .state_allowances
        .unwrap_or(0)
        .max(0)
        .saturating_mul(277_500);
    let annual = annualise(state_taxable_wage_cents(input), input.pay_period);
    let tax = annual.saturating_sub(exemption).max(0) as f64 * 0.0495;
    round_withholding(tax / input.pay_period.periods_per_year() as f64)
}

fn massachusetts(input: &PayrollTaxInput) -> i64 {
    round_withholding(state_taxable_wage_cents(input) as f64 * 0.05)
}
