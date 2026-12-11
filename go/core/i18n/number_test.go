package i18n

import (
	"math"
	"testing"
)

func TestLocaleNumberFormatting(t *testing.T) {
	group, ungroup := true, false
	zero, two := 0, 2
	for _, item := range []struct {
		locale string
		value  float64
		config NumberFormatOptions
		want   string
	}{
		{"en", -1234.5, NumberFormatOptions{Style: Currency, Currency: "USD"}, "-$1,234.50"},
		{"fr", 1234.5, NumberFormatOptions{Style: Currency, Currency: "EUR"}, "1\u202f234,50\u00a0€"},
		{"ja", 1234.5, NumberFormatOptions{Style: Currency, Currency: "JPY"}, "￥1,235"},
		{"es", 1234.5, NumberFormatOptions{}, "1234,5"},
		{"es", 1234.5, NumberFormatOptions{UseGrouping: &group}, "1.234,5"},
		{"hi-IN", 12345678.91, NumberFormatOptions{}, "1,23,45,678.91"},
		{"hi-IN", 12345.678, NumberFormatOptions{UseGrouping: &ungroup, MaximumFractionDigits: &two}, "12345.68"},
		{"en", 1.005, NumberFormatOptions{MinimumFractionDigits: &two, MaximumFractionDigits: &two}, "1.01"},
		{"en", -1.5, NumberFormatOptions{MaximumFractionDigits: &zero}, "-2"},
		{"en", 0.125, NumberFormatOptions{Style: Percent}, "13%"},
		{"ar", 0.125, NumberFormatOptions{Style: Percent}, "13\u200e%\u200e"},
		{"en", 1, NumberFormatOptions{Style: Unit, Unit: "mile"}, "1 mi"},
		{"fr", 1.5, NumberFormatOptions{Style: Unit, Unit: "kilometer-per-hour"}, "1,5\u202fkm/h"},
		{"en", math.Copysign(0, -1), NumberFormatOptions{}, "-0"},
		{"en", math.Inf(1), NumberFormatOptions{}, "∞"},
		{"en", math.NaN(), NumberFormatOptions{}, "NaN"},
	} {
		translator := NewMemory(item.locale)
		if got, err := translator.FormatNumber(item.value, item.config); err != nil || got != item.want {
			t.Errorf("%s %v number format: got %q, want %q (%v)", item.locale, item.value, got, item.want, err)
		}
	}
	for _, options := range []NumberFormatOptions{
		{Style: Currency, Currency: "invalid"}, {Style: Unit}, {Style: "unsupported"},
		{MinimumFractionDigits: &two, MaximumFractionDigits: &zero},
	} {
		if _, err := FormatNumber(1, "en", options); err == nil {
			t.Fatal("invalid number format did not surface a configuration error")
		}
	}
}
