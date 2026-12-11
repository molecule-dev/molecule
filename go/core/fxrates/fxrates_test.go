package fxrates

import (
	"context"
	"errors"
	"math"
	"testing"
)

type fixed DailyRates

func (s fixed) Daily(context.Context, Options) (DailyRates, error) { return DailyRates(s), nil }
func (s fixed) Currencies(context.Context) ([]string, error)       { return nil, nil }

func TestCrossRatesAndMinorUnits(t *testing.T) {
	svc, err := New(fixed{Pivot: "USD", Rates: map[string]float64{"USD": 1, "EUR": 0.5, "JPY": 150, "KWD": 0.3}})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := svc.GetRate(t.Context(), " eur ", "JPY", Options{}); got != 300 || err != nil {
		t.Fatalf("cross rate = %d, error = %v", int(got), err)
	}
	for _, tc := range []struct {
		from, to string
		in, want int64
	}{
		{"USD", "JPY", 100, 150}, {"JPY", "USD", 150, 100}, {"USD", "KWD", 100, 300},
		{"USD", "EUR", 5, 3}, {"USD", "EUR", -5, -2}, {"USD", "EUR", -6, -3}, {"USD", "USD", math.MinInt64, math.MinInt64},
	} {
		if got, err := svc.Convert(t.Context(), tc.in, tc.from, tc.to, Options{}); got != tc.want || err != nil {
			t.Errorf("converted %d %s to %d %s, expected %d, error %v", tc.in, tc.from, got, tc.to, tc.want, err)
		}
	}
	if _, err := svc.Convert(t.Context(), math.MaxInt64, "USD", "JPY", Options{}); !errors.Is(err, ErrOverflow) {
		t.Fatal("an overflowing currency conversion was not rejected")
	}
	if _, err := svc.GetRate(t.Context(), "usd", "CAD", Options{}); !errors.Is(err, ErrCurrency) {
		t.Fatal("missing quote was accepted")
	}
	if _, err := new(Client).Daily(t.Context(), Options{}); !errors.Is(err, ErrSnapshot) {
		t.Fatal("zero-value provider should fail closed")
	}
}
