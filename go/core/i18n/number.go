package i18n

import (
	"errors"
	"math"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/text/currency"
	"golang.org/x/text/feature/plural"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

// NumberStyle selects the locale convention applied to a numeric value.
type NumberStyle string

const (
	Decimal  NumberStyle = "decimal"
	Percent  NumberStyle = "percent"
	Currency NumberStyle = "currency"
	Unit     NumberStyle = "unit"
)

// NumberFormatOptions controls number style, fraction digits, and grouping.
type NumberFormatOptions struct {
	Style                 NumberStyle
	Currency, Unit        string
	MinimumFractionDigits *int
	MaximumFractionDigits *int
	UseGrouping           *bool
}

type numericFormats struct {
	Digits                 [10]string
	NaN, Infinity          string
	Decimal, Percent       numericLayout
	Currency, CurrencyCode numericLayout
	Units                  map[string]map[PluralForm][2][2]string
}

type numericLayout struct {
	Decimal, Group     string
	Primary, Secondary int
	Auto, Always       int
	Positive, Negative [2]string
}

// FormatNumber renders a value using the active locale.
func (p *Memory) FormatNumber(value float64, options NumberFormatOptions) (string, error) {
	return FormatNumber(value, p.Locale(), options)
}

// FormatNumber renders a value using locale-specific signs, grouping, and affixes.
func FormatNumber(value float64, locale string, options NumberFormatOptions) (string, error) {
	tag, formats := findFormats(locale)
	return formats.Number.format(value, tag, options)
}

func (formats numericFormats) format(value float64, locale language.Tag, options NumberFormatOptions) (string, error) {
	layout, defaultMin, defaultMax, scale := formats.Decimal, 0, 3, 0
	var symbol string
	var units map[PluralForm][2][2]string
	switch options.Style {
	case "", Decimal:
	case Percent:
		layout, defaultMax, scale = formats.Percent, 0, 2
	case Currency:
		code := strings.ToUpper(options.Currency)
		if len(code) != 3 || strings.ContainsFunc(code, func(r rune) bool { return r < 'A' || r > 'Z' }) {
			return "", errors.New("i18n: currency code must have three letters")
		}
		layout, defaultMin, defaultMax = formats.CurrencyCode, 2, 2
		symbol = code
		if unit, err := currency.ParseISO(code); err == nil {
			defaultMin, _ = currency.Standard.Rounding(unit)
			defaultMax = defaultMin
			symbol = message.NewPrinter(locale).Sprint(currency.Symbol(unit))
			if strings.ContainsFunc(symbol, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsSpace(r) }) {
				layout = formats.Currency
			}
		}
	case Unit:
		units = formats.Units[options.Unit]
		if len(units) == 0 {
			return "", errors.New("i18n: unknown number unit")
		}
	default:
		return "", errors.New("i18n: unsupported number style")
	}
	minimum, maximum := defaultMin, defaultMax
	if options.MaximumFractionDigits != nil {
		maximum = *options.MaximumFractionDigits
		minimum = min(minimum, maximum)
	}
	if options.MinimumFractionDigits != nil {
		minimum = *options.MinimumFractionDigits
		if options.MaximumFractionDigits == nil {
			maximum = max(maximum, minimum)
		}
	}
	if minimum < 0 || maximum > 100 || maximum < minimum {
		return "", errors.New("i18n: invalid fraction digit bounds")
	}
	negative := math.Signbit(value) && !math.IsNaN(value)
	affix := layout.Positive
	if negative {
		affix = layout.Negative
	}
	text := formats.Infinity
	form := Other
	if math.IsNaN(value) {
		text = formats.NaN
	} else if !math.IsInf(value, 0) {
		integer, fraction := roundedDecimal(value, scale, minimum, maximum)
		text = formats.digits(integer, fraction, layout, options.UseGrouping)
		if units != nil {
			form = decimalPlural(locale, integer, fraction)
		}
	}
	if units != nil {
		pair, ok := units[form]
		if !ok {
			pair = units[Other]
		}
		affix = pair[0]
		if negative {
			affix = pair[1]
		}
	}
	return strings.ReplaceAll(affix[0], "\uE010", symbol) + text + strings.ReplaceAll(affix[1], "\uE010", symbol), nil
}

func roundedDecimal(value float64, scale, minimum, maximum int) (string, string) {
	integer, fraction, _ := strings.Cut(strconv.FormatFloat(math.Abs(value), 'f', -1, 64), ".")
	point := len(integer) + scale
	digits := []byte(integer + fraction)
	for len(digits) < point {
		digits = append(digits, '0')
	}
	keep := point + maximum
	if len(digits) > keep {
		roundUp := digits[keep] >= '5'
		digits = digits[:keep]
		if roundUp {
			index := len(digits) - 1
			for index >= 0 && digits[index] == '9' {
				digits[index] = '0'
				index--
			}
			if index < 0 {
				digits = append([]byte{'1'}, digits...)
				point++
			} else {
				digits[index]++
			}
		}
	}
	integer = strings.TrimLeft(string(digits[:point]), "0")
	if integer == "" {
		integer = "0"
	}
	fraction = strings.TrimRight(string(digits[point:]), "0")
	return integer, fraction + strings.Repeat("0", max(0, minimum-len(fraction)))
}

func (formats numericFormats) digits(integer, fraction string, layout numericLayout, grouping *bool) string {
	minimum := layout.Auto
	if grouping != nil && *grouping {
		minimum = layout.Always
	}
	useGrouping := (grouping == nil || *grouping) && len(integer) >= minimum && layout.Primary > 0 && layout.Secondary > 0
	var text strings.Builder
	for index := range len(integer) {
		remaining := len(integer) - index
		if useGrouping && index > 0 && remaining >= layout.Primary && (remaining-layout.Primary)%layout.Secondary == 0 {
			text.WriteString(layout.Group)
		}
		text.WriteString(formats.Digits[integer[index]-'0'])
	}
	if len(fraction) > 0 {
		text.WriteString(layout.Decimal)
		for index := range len(fraction) {
			text.WriteString(formats.Digits[fraction[index]-'0'])
		}
	}
	return text.String()
}

func decimalPlural(locale language.Tag, integer, fraction string) PluralForm {
	digits := []byte(integer + fraction)
	for index := range digits {
		digits[index] -= '0'
	}
	form := plural.Cardinal.MatchDigits(locale, digits, len(integer), len(fraction))
	return [...]PluralForm{Other, Zero, One, Two, Few, Many}[form]
}
