package i18n

import (
	"math"

	"golang.org/x/text/feature/plural"
	"golang.org/x/text/language"
	"golang.org/x/text/number"
)

// PluralForm is a CLDR cardinal category.
type PluralForm string

const (
	Other PluralForm = "other"
	Zero  PluralForm = "zero"
	One   PluralForm = "one"
	Two   PluralForm = "two"
	Few   PluralForm = "few"
	Many  PluralForm = "many"
)

// PluralRule maps CLDR categories to a string with an explicit default.
type PluralRule struct {
	Zero  *string `json:"zero,omitempty"`
	One   *string `json:"one,omitempty"`
	Two   *string `json:"two,omitempty"`
	Few   *string `json:"few,omitempty"`
	Many  *string `json:"many,omitempty"`
	Other string  `json:"other"`
}

// Select chooses the matching localized form or the default.
func (rule PluralRule) Select(count float64, locale string) string {
	forms := map[PluralForm]*string{Zero: rule.Zero, One: rule.One, Two: rule.Two, Few: rule.Few, Many: rule.Many}
	if value := forms[GetPluralForm(count, locale)]; value != nil {
		return *value
	}
	return rule.Other
}

// GetPluralForm selects a CLDR cardinal category using ordinary decimal rounding.
func GetPluralForm(count float64, locale string) PluralForm {
	if math.IsNaN(count) || math.IsInf(count, 0) {
		return Other
	}
	tag, err := language.Parse(normalize(locale))
	if err != nil {
		tag = language.English
	}
	digits := number.Decimal(math.Abs(count)).Digits(nil, tag, -1)
	form := plural.Cardinal.MatchDigits(tag, digits.Digits, int(digits.Exp), digits.NumFracDigits())
	return [...]PluralForm{Other, Zero, One, Two, Few, Many}[form]
}
