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
