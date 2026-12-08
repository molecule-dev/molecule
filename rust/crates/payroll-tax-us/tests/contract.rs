use std::fmt::Write;

use molecule_api_payroll_tax_us::{
    FilingStatus, PayPeriod, PayrollTaxInput, PreTaxDeductions, SUPPORTED_TAX_YEARS, TaxBracket,
    TaxYear, additional_medicare_filing_threshold_cents, annualise, apply_brackets,
    calculate_additional_medicare, calculate_federal, calculate_medicare, calculate_payroll_tax,
    calculate_social_security, calculate_state, federal_brackets, federal_standard_deduction,
    get_state_calculator, is_supported_tax_year, register_state_calculator, resolve_tax_year,
    state_taxable_wage_cents, unregister_state_calculator,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[test]
fn complete_payroll_matches_typescript_across_filing_periods_states_and_thresholds() {
    let filing_statuses = [
        FilingStatus::Single,
        FilingStatus::MarriedJointly,
        FilingStatus::MarriedSeparately,
        FilingStatus::HeadOfHousehold,
    ];
    let pay_periods = [
        PayPeriod::Weekly,
        PayPeriod::Biweekly,
        PayPeriod::Semimonthly,
        PayPeriod::Monthly,
        PayPeriod::Annual,
    ];
    let states = [
        None,
        Some("cA"),
        Some("NY"),
        Some("TX"),
        Some("FL"),
        Some("IL"),
        Some("MA"),
        Some("unknown"),
    ];
    let wages = [0, 11111, 49999, 500000, 3400000, 11529006, 500000000];
    let ytd_wages = [0, 16850000, 17600000, 19999000, 20001000];
    let mut hash = Sha256::new();
    let mut count = 0;
    let mut line = String::new();
    for year in SUPPORTED_TAX_YEARS {
        for filing_status in filing_statuses {
            for pay_period in pay_periods {
                for state in states {
                    for gross_cents in wages {
                        for ytd_cents in ytd_wages {
                            let result = calculate_payroll_tax(&PayrollTaxInput {
                                gross_cents,
                                filing_status,
                                pay_period,
                                ytd_cents,
                                state: state.map(str::to_owned),
                                state_allowances: Some(count % 4),
                                pre_tax: [
                                    None,
                                    deductions(25000, 0),
                                    deductions(0, 10000),
                                    deductions(12001, 903),
                                    deductions(-2500, 1001),
                                ][count as usize % 5],
                                year: Some(year),
                            })
                            .unwrap();
                            writeln!(
                                line,
                                "{},{},{},{},{},{},{},{}",
                                result.federal_cents,
                                result.fica_cents,
                                result.medicare_cents,
                                result.additional_medicare_cents,
                                result.state_cents,
                                result.pre_tax_cents,
                                result.tax_cents,
                                result.net_cents
                            )
                            .unwrap();
                            hash.update(line.as_bytes());
                            line.clear();
                            count += 1;
                        }
                    }
                }
            }
        }
    }
    let expected: Value = serde_json::from_str(include_str!("typescript-fixture.json")).unwrap();
    assert_eq!(expected["cases"], count);
    assert_eq!(expected["sha256"], format!("{:x}", hash.finalize()));
}

fn deductions(retirement401k: i64, health_premium: i64) -> Option<PreTaxDeductions> {
    Some(PreTaxDeductions {
        retirement401k,
        health_premium,
    })
}

#[test]
fn payroll_public_helpers_validate_tax_year_fica_caps_and_registry_lifecycle() {
    assert!(is_supported_tax_year(2024));
    assert_eq!(resolve_tax_year(Some(2025)).unwrap(), TaxYear::Y2025);
    assert!(
        resolve_tax_year(Some(2030))
            .unwrap_err()
            .to_string()
            .contains("2030")
    );
    assert!(calculate_federal(0, FilingStatus::Single, PayPeriod::Weekly, Some(2030)).is_err());
    assert_eq!(annualise(100, PayPeriod::Semimonthly), 2400);
    assert_eq!(
        federal_standard_deduction(TaxYear::Y2025, FilingStatus::MarriedJointly),
        3_000_000
    );
    assert_eq!(
        federal_brackets(TaxYear::Y2024, FilingStatus::HeadOfHousehold)[1].threshold_cents,
        1_330_000
    );
    assert_eq!(
        apply_brackets(
            8_000,
            &[
                TaxBracket {
                    threshold_cents: 0,
                    rate: 0.1
                },
                TaxBracket {
                    threshold_cents: 5_000,
                    rate: 0.2
                }
            ]
        ),
        1_100.0
    );
    assert_eq!(
        calculate_social_security(30_000, 17_600_000, Some(2025)),
        Ok(620)
    );
    assert_eq!(calculate_medicare(500_000), 7_250);
    assert_eq!(calculate_additional_medicare(100_000, 19_990_000), 810);
    assert_eq!(
        additional_medicare_filing_threshold_cents(FilingStatus::MarriedSeparately),
        12_500_000
    );

    let input = PayrollTaxInput {
        gross_cents: 455_000,
        filing_status: FilingStatus::Single,
        pay_period: PayPeriod::Biweekly,
        ytd_cents: 0,
        state: Some("zZ".to_owned()),
        state_allowances: None,
        pre_tax: deductions(5_000, 10_000),
        year: Some(2024),
    };
    assert_eq!(state_taxable_wage_cents(&input), 440_000);
    assert_eq!(calculate_state(&input), 0);
    register_state_calculator("zz", |input| state_taxable_wage_cents(input) / 10);
    assert!(get_state_calculator("ZZ").is_some());
    assert_eq!(calculate_state(&input), 44_000);
    register_state_calculator("ZZ", |_| -1);
    assert_eq!(calculate_state(&input), 0);
    unregister_state_calculator("ZZ");
    assert!(get_state_calculator("zz").is_none());
}
