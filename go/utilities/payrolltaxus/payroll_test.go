package payrolltaxus

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestPaychecksMatchTypeScriptSchedules(t *testing.T) {
	file, err := os.Open("testdata/typescript-paychecks.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	cases := bufio.NewScanner(file)
	count := 0
	for cases.Scan() {
		var fixture struct {
			Input    PayrollTaxInput  `json:"input"`
			Expected PayrollTaxResult `json:"expected"`
		}
		count++
		if err := json.Unmarshal(cases.Bytes(), &fixture); err != nil {
			t.Fatal(err)
		}
		result, err := CalculatePayrollTax(fixture.Input)
		if err != nil || result != fixture.Expected {
			t.Errorf("TypeScript paycheck %d: got %+v, want %+v, err=%v", count, result, fixture.Expected, err)
		}
	}
	if err := cases.Err(); err != nil || count != 25 {
		t.Fatalf("read all TypeScript cases: count=%d err=%v", count, err)
	}
}

func TestPayrollSchedulesAndUnsupportedYears(t *testing.T) {
	if got := SupportedTaxYears(); !slices.Equal(got, []TaxYear{2024, 2025}) {
		t.Fatalf("supported schedules: %v", got)
	}
	for _, year := range []TaxYear{2024, 2025} {
		for _, status := range []FilingStatus{Single, MarriedJointly, MarriedSeparately, HeadOfHousehold} {
			deduction, exists := FederalStandardDeduction(year, status)
			if !exists || deduction <= 0 {
				t.Fatalf("no federal deduction for %v in %v", status, year)
			}
			brackets := FederalBrackets(year, status)
			if len(brackets) != 8 || !slices.IsSortedFunc(brackets, func(a, b TaxBracket) int {
				return int(a.ThresholdCents - b.ThresholdCents)
			}) {
				t.Fatalf("unexpected federal brackets for %v in %v", status, year)
			}
			brackets[0].ThresholdCents = 99
			if FederalBrackets(year, status)[0].ThresholdCents != 0 {
				t.Fatal("a caller can mutate the shared tax schedule")
			}
		}
	}
	if _, err := CalculatePayrollTax(PayrollTaxInput{Year: 2026}); !errors.Is(err, ErrYear) {
		t.Fatalf("unsupported year must fail without using stale tables: %v", err)
	}
	if year, err := ResolveTaxYear(0); IsSupportedTaxYear(TaxYear(time.Now().Year())) != (err == nil && year != 0) {
		t.Fatalf("omitted year did not use the current calendar year: %v %v", year, err)
	}
	if _, err := CalculateFederal(100_000, Single, PayPeriod("invalid"), 2025); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid period was not rejected: %v", err)
	}
	if _, err := CalculateFederal(100_000, FilingStatus("invalid"), Biweekly, 2025); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid filing status was not rejected: %v", err)
	}
	if _, err := Annualise(maxAmountCents+1, Weekly); !errors.Is(err, ErrInput) {
		t.Fatalf("unsafe wage was not rejected: %v", err)
	}
	if threshold, ok := AdditionalMedicareFilingThreshold(MarriedSeparately); !ok || threshold != 125_000_00 {
		t.Fatalf("incorrect Additional Medicare reconciliation threshold: %v", threshold)
	}
}

func TestStateRegistryIsolatedOverridesAndRemoval(t *testing.T) {
	a, b := NewStateRegistry(), NewStateRegistry()
	input := PayrollTaxInput{GrossCents: 1000, FilingStatus: Single, PayPeriod: Annual, State: "ma"}
	if baseline := a.CalculateState(input); baseline != 50 {
		t.Fatalf("state withholding baseline: %d", baseline)
	}
	if err := a.RegisterStateCalculator("Ma", func(PayrollTaxInput) int64 { return 15 }); err != nil {
		t.Fatal(err)
	}
	if a.CalculateState(input) != 15 || b.CalculateState(input) != 50 {
		t.Fatal("override was not bound to the case-insensitive app registry")
	}
	var arrivals sync.WaitGroup
	for range 8 {
		arrivals.Go(func() {
			for range 25 {
				_, _ = a.GetStateCalculator("ma")
				_ = b.RegisterStateCalculator("MA", func(PayrollTaxInput) int64 { return -5 })
			}
		})
	}
	arrivals.Wait()
	a.UnregisterStateCalculator("MA")
	if _, found := a.GetStateCalculator("ma"); found || a.CalculateState(input) != 0 || b.CalculateState(input) != 0 {
		t.Fatal("unregistered state or negative custom withholding produced taxes")
	}
}
