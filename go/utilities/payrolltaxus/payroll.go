// Package payrolltaxus calculates US W-2 paycheck withholding using pinned schedules.
package payrolltaxus

import (
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"time"
)

type TaxYear int
type FilingStatus string
type PayPeriod string

const (
	Single            FilingStatus = "single"
	MarriedJointly    FilingStatus = "married-jointly"
	MarriedSeparately FilingStatus = "married-separately"
	HeadOfHousehold   FilingStatus = "head-of-household"
)

const (
	Weekly      PayPeriod = "weekly"
	Biweekly    PayPeriod = "biweekly"
	Semimonthly PayPeriod = "semimonthly"
	Monthly     PayPeriod = "monthly"
	Annual      PayPeriod = "annual"
)

var ErrYear = errors.New("payroll tax: no tables for the requested year")
var ErrInput = errors.New("payroll tax: unsupported filing status, pay period, or amount")

type PreTaxDeductions struct {
	Retirement401k int64 `json:"retirement401k,omitempty"`
	HealthPremium  int64 `json:"healthPremium,omitempty"`
}

type PayrollTaxInput struct {
	GrossCents      int64            `json:"grossCents"`
	FilingStatus    FilingStatus     `json:"filingStatus"`
	PayPeriod       PayPeriod        `json:"payPeriod"`
	YTDCents        int64            `json:"ytdCents"`
	State           string           `json:"state,omitempty"`
	StateAllowances int64            `json:"stateAllowances,omitempty"`
	PreTax          PreTaxDeductions `json:"preTax,omitzero"`
	Year            TaxYear          `json:"year,omitempty"`
}

type PayrollTaxResult struct {
	FederalCents            int64 `json:"federalCents"`
	FICACents               int64 `json:"ficaCents"`
	MedicareCents           int64 `json:"medicareCents"`
	AdditionalMedicareCents int64 `json:"additionalMedicareCents"`
	StateCents              int64 `json:"stateCents"`
	NetCents                int64 `json:"netCents"`
	PreTaxCents             int64 `json:"preTaxCents"`
	TaxCents                int64 `json:"taxCents"`
}

type TaxBracket struct {
	ThresholdCents int64   `json:"thresholdCents"`
	Rate           float64 `json:"rate"`
}

type yearTables struct {
	ssCap     int64
	federal   map[FilingStatus][]TaxBracket
	deduction map[FilingStatus]int64
}

var periods = map[PayPeriod]int64{Weekly: 52, Biweekly: 26, Semimonthly: 24, Monthly: 12, Annual: 1}
var additionalFilingThreshold = map[FilingStatus]int64{
	Single: 200_000_00, MarriedJointly: 250_000_00, MarriedSeparately: 125_000_00, HeadOfHousehold: 200_000_00,
}

// SupportedTaxYears returns the available schedules in ascending order.
func SupportedTaxYears() []TaxYear { return slices.Sorted(maps.Keys(tables)) }
func IsSupportedTaxYear(year TaxYear) bool {
	_, exists := tables[year]
	return exists
}

// ResolveTaxYear uses the local calendar year when year is zero.
func ResolveTaxYear(year TaxYear) (TaxYear, error) {
	if year == 0 {
		year = TaxYear(time.Now().Year())
	}
	if !IsSupportedTaxYear(year) {
		return 0, fmt.Errorf("%w for %d (supported: %v)", ErrYear, year, SupportedTaxYears())
	}
	return year, nil
}

func PeriodsPerYear(period PayPeriod) (int64, bool) {
	count, valid := periods[period]
	return count, valid
}

func FederalBrackets(year TaxYear, status FilingStatus) []TaxBracket {
	return slices.Clone(tables[year].federal[status])
}

func FederalStandardDeduction(year TaxYear, status FilingStatus) (int64, bool) {
	amount, exists := tables[year].deduction[status]
	return amount, exists
}

func AdditionalMedicareFilingThreshold(status FilingStatus) (int64, bool) {
	amount, exists := additionalFilingThreshold[status]
	return amount, exists
}

const maxAmountCents = 1<<53 - 1

func validAmount(amount int64) bool {
	return amount >= -maxAmountCents && amount <= maxAmountCents
}

func Annualise(wageCents int64, period PayPeriod) (int64, error) {
	count, valid := PeriodsPerYear(period)
	if !valid || !validAmount(wageCents) {
		return 0, ErrInput
	}
	return wageCents * count, nil
}

// ApplyBrackets returns unrounded annual tax for a sorted marginal schedule.
func ApplyBrackets(annualCents int64, brackets []TaxBracket) float64 {
	var result float64
	for i, bracket := range brackets {
		if annualCents <= bracket.ThresholdCents {
			break
		}
		upper := annualCents
		if i+1 < len(brackets) {
			upper = min(upper, brackets[i+1].ThresholdCents)
		}
		if slice := upper - bracket.ThresholdCents; slice > 0 {
			result += float64(slice) * bracket.Rate
		}
	}
	return result
}

func CalculateFederal(wageCents int64, status FilingStatus, period PayPeriod, year TaxYear) (int64, error) {
	resolved, err := ResolveTaxYear(year)
	if err != nil {
		return 0, err
	}
	annual, err := Annualise(wageCents, period)
	brackets, exists := tables[resolved].federal[status]
	if err != nil || !exists {
		return 0, ErrInput
	}
	return roundWithholding(ApplyBrackets(annual, brackets) / float64(periods[period])), nil
}

func CalculateSocialSecurity(wageCents, ytdCents int64, year TaxYear) (int64, error) {
	resolved, err := ResolveTaxYear(year)
	if err != nil {
		return 0, err
	}
	if !validAmount(wageCents) || !validAmount(ytdCents) {
		return 0, ErrInput
	}
	return roundWithholding(float64(min(wageCents, tables[resolved].ssCap-ytdCents)) * 0.062), nil
}

func CalculateMedicare(wageCents int64) int64 {
	return roundWithholding(float64(wageCents) * 0.0145)
}

func CalculateAdditionalMedicare(wageCents, ytdCents int64) int64 {
	const threshold = 200_000_00
	excess := float64(wageCents) + float64(ytdCents) - threshold
	return roundWithholding(min(float64(wageCents), excess) * 0.009)
}

func roundWithholding(cents float64) int64 {
	return int64(math.Round(max(0, cents)))
}

func CalculatePayrollTax(input PayrollTaxInput) (PayrollTaxResult, error) {
	return defaultStates.CalculatePayrollTax(input)
}

func (r *StateRegistry) CalculatePayrollTax(input PayrollTaxInput) (PayrollTaxResult, error) {
	year, err := ResolveTaxYear(input.Year)
	if err != nil {
		return PayrollTaxResult{}, err
	}
	if !validAmount(input.GrossCents) || !validAmount(input.YTDCents) || !validAmount(input.StateAllowances) ||
		!validAmount(input.PreTax.Retirement401k) || !validAmount(input.PreTax.HealthPremium) {
		return PayrollTaxResult{}, ErrInput
	}
	retirement := max(0, input.PreTax.Retirement401k)
	health := max(0, input.PreTax.HealthPremium)
	federalWage := max(0, input.GrossCents-retirement-health)
	ficaWage := max(0, input.GrossCents-health)
	federal, err := CalculateFederal(federalWage, input.FilingStatus, input.PayPeriod, year)
	if err != nil {
		return PayrollTaxResult{}, err
	}
	fica, err := CalculateSocialSecurity(ficaWage, input.YTDCents, year)
	if err != nil {
		return PayrollTaxResult{}, err
	}
	result := PayrollTaxResult{
		FederalCents: federal, FICACents: fica, MedicareCents: CalculateMedicare(ficaWage),
		AdditionalMedicareCents: CalculateAdditionalMedicare(ficaWage, input.YTDCents),
		StateCents:              r.CalculateState(input),
		PreTaxCents:             retirement + health,
	}
	if !validAmount(result.StateCents) {
		return PayrollTaxResult{}, ErrInput
	}
	result.TaxCents = result.FederalCents + result.FICACents + result.MedicareCents + result.AdditionalMedicareCents + result.StateCents
	result.NetCents = input.GrossCents - result.TaxCents - result.PreTaxCents
	return result, nil
}
