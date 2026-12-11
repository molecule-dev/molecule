package payrolltaxus

import (
	"strings"
	"sync"
)

type StateCalculator func(PayrollTaxInput) int64

// StateRegistry holds independent state withholding schedules for an app.
type StateRegistry struct {
	mu          sync.RWMutex
	calculators map[string]StateCalculator
}

func NewStateRegistry() *StateRegistry {
	return &StateRegistry{calculators: map[string]StateCalculator{
		"CA": california, "NY": newYork, "IL": illinois, "MA": massachusetts,
		"TX": noStateTax, "FL": noStateTax,
	}}
}

var defaultStates = NewStateRegistry()

func GetStateCalculator(state string) (StateCalculator, bool) {
	return defaultStates.GetStateCalculator(state)
}
func RegisterStateCalculator(state string, calculator StateCalculator) error {
	return defaultStates.RegisterStateCalculator(state, calculator)
}
func UnregisterStateCalculator(state string) { defaultStates.UnregisterStateCalculator(state) }
func CalculateState(input PayrollTaxInput) int64 {
	return defaultStates.CalculateState(input)
}

func (r *StateRegistry) GetStateCalculator(state string) (StateCalculator, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	calculate, exists := r.calculators[strings.ToUpper(state)]
	return calculate, exists
}

func (r *StateRegistry) RegisterStateCalculator(state string, calculator StateCalculator) error {
	if state == "" || calculator == nil {
		return ErrInput
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.calculators == nil {
		r.calculators = make(map[string]StateCalculator)
	}
	r.calculators[strings.ToUpper(state)] = calculator
	return nil
}

func (r *StateRegistry) UnregisterStateCalculator(state string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.calculators, strings.ToUpper(state))
}

func (r *StateRegistry) CalculateState(input PayrollTaxInput) int64 {
	calculate, exists := r.GetStateCalculator(input.State)
	if !exists {
		return 0
	}
	return max(0, calculate(input))
}

func StateTaxableWageCents(input PayrollTaxInput) int64 {
	return max(0, input.GrossCents-input.PreTax.Retirement401k-input.PreTax.HealthPremium)
}

var californiaDeduction = map[FilingStatus]int64{
	Single: 5_540_00, MarriedJointly: 11_080_00, MarriedSeparately: 5_540_00, HeadOfHousehold: 11_080_00,
}

func annualStateWage(input PayrollTaxInput) (int64, float64) {
	frequency := periods[input.PayPeriod]
	if frequency == 0 {
		return 0, 1
	}
	wage := StateTaxableWageCents(input)
	return wage * frequency, float64(frequency)
}

func california(input PayrollTaxInput) int64 {
	annual, periods := annualStateWage(input)
	brackets := caSingle
	if input.FilingStatus == MarriedJointly {
		brackets = caJoint
	}
	return roundWithholding(ApplyBrackets(annual-californiaDeduction[input.FilingStatus], brackets) / periods)
}

func newYork(input PayrollTaxInput) int64 {
	annual, periods := annualStateWage(input)
	brackets := nySingle
	if input.FilingStatus == MarriedJointly {
		brackets = nyJoint
	}
	return roundWithholding(ApplyBrackets(annual, brackets) / periods)
}

func illinois(input PayrollTaxInput) int64 {
	annual, periods := annualStateWage(input)
	exemption := float64(max(0, input.StateAllowances)) * 2_775_00
	return roundWithholding((float64(annual) - exemption) * 0.0495 / periods)
}

func massachusetts(input PayrollTaxInput) int64 {
	return roundWithholding(float64(StateTaxableWageCents(input)) * 0.05)
}

func noStateTax(PayrollTaxInput) int64 { return 0 }
