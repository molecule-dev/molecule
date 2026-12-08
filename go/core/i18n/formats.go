package i18n

import (
	_ "embed"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/language"
	"golang.org/x/text/message"
	"golang.org/x/text/number"
)

//go:embed formats.json
var formatData []byte

type localeFormats struct {
	List      map[ListType][][]string
	Alternate map[ListType][][]string
	Relative  map[RelativeUnit]relativeFormat
	Number    numericFormats
	Date      dateFormats
}

type relativeFormat struct {
	Fixed        map[string]string
	Past, Future map[PluralForm][]string
}

var localeFormatData = sync.OnceValue(func() map[string]localeFormats {
	var formats map[string]localeFormats
	if err := json.Unmarshal(formatData, &formats); err != nil {
		panic("i18n: invalid embedded locale formatting data")
	}
	return formats
})

func findFormats(locale string) (language.Tag, localeFormats) {
	tag, err := language.Parse(normalize(locale))
	if err != nil {
		tag = language.English
	}
	data := localeFormatData()
	for candidate := tag; candidate != language.Und; candidate = candidate.Parent() {
		if found, ok := data[normalize(candidate.String())]; ok {
			return tag, found
		}
	}
	return language.English, data["en"]
}

// ListType selects the connecting grammar for localized lists.
type ListType string

const (
	Conjunction ListType = "conjunction"
	Disjunction ListType = "disjunction"
	UnitList    ListType = "unit"
)

// FormatList joins values with the active locale's list pattern.
func (p *Memory) FormatList(items []string, kind ListType) string {
	return FormatList(items, p.Locale(), kind)
}

// FormatList joins values in the requested locale.
func FormatList(items []string, locale string, kind ListType) string {
	if len(items) <= 1 {
		return strings.Join(items, "")
	}
	tag, formats := findFormats(locale)
	if kind == "" {
		kind = Conjunction
	}
	patterns := formats.List[kind]
	if withContext := formats.Alternate[kind]; len(withContext) == 3 && contextualList(tag, kind, items[len(items)-1]) {
		patterns = withContext
	}
	if len(patterns) != 3 {
		return strings.Join(items, ", ")
	}
	var result strings.Builder
	if len(items) <= 3 {
		pattern := patterns[len(items)-2]
		for index, item := range items {
			result.WriteString(pattern[index])
			result.WriteString(item)
		}
		result.WriteString(pattern[len(items)])
		return result.String()
	}
	sequence := patterns[2]
	result.WriteString(sequence[0])
	result.WriteString(items[0])
	result.WriteString(sequence[1])
	result.WriteString(items[1])
	for _, item := range items[2 : len(items)-1] {
		result.WriteString(sequence[2])
		result.WriteString(item)
	}
	result.WriteString(sequence[4])
	result.WriteString(items[len(items)-1])
	result.WriteString(sequence[5])
	return result.String()
}

func contextualList(tag language.Tag, kind ListType, last string) bool {
	base, _ := tag.Base()
	switch base.String() {
	case "es":
		word := strings.ToLower(last)
		if kind == Conjunction {
			return strings.HasPrefix(word, "i") || strings.HasPrefix(word, "hi") &&
				!strings.HasPrefix(word, "hie") && !strings.HasPrefix(word, "hia")
		}
		return strings.HasPrefix(word, "o") || strings.HasPrefix(word, "ho") || strings.HasPrefix(word, "8") || word == "11"
	case "he":
		first, _ := utf8.DecodeRuneInString(last)
		return unicode.Is(unicode.Hebrew, first)
	}
	return false
}

// RelativeUnit is the time unit used to describe a difference from the current time.
type RelativeUnit string

const (
	Second  RelativeUnit = "second"
	Minute  RelativeUnit = "minute"
	Hour    RelativeUnit = "hour"
	Day     RelativeUnit = "day"
	Week    RelativeUnit = "week"
	Month   RelativeUnit = "month"
	Quarter RelativeUnit = "quarter"
	Year    RelativeUnit = "year"
)

// RelativeTimeOptions may specify the unit and a clock value for a reproducible result.
type RelativeTimeOptions struct {
	Unit RelativeUnit
	Now  time.Time
	// PreciseThresholds picks the unit before rounding the difference to seconds.
	PreciseThresholds bool
}

var unitMilliseconds = map[RelativeUnit]float64{
	Second: 1000, Minute: 60000, Hour: 3600000, Day: 86400000, Week: 604800000,
	Month: 2592000000, Quarter: 7776000000, Year: 31536000000,
}

// FormatRelativeTime describes when an event occurred using the active locale.
func (p *Memory) FormatRelativeTime(when time.Time, options RelativeTimeOptions) (string, error) {
	return FormatRelativeTime(when, p.Locale(), options)
}

// FormatRelativeTime uses locale-specific numeric and calendar language.
func FormatRelativeTime(when time.Time, locale string, options RelativeTimeOptions) (string, error) {
	if options.Now.IsZero() {
		options.Now = time.Now()
	}
	difference := float64(when.UnixMilli()) - float64(options.Now.UnixMilli())
	unit := RelativeUnit(strings.TrimSuffix(string(options.Unit), "s"))
	if unit == "" {
		seconds := difference / 1000
		if !options.PreciseThresholds {
			seconds = math.Floor(seconds + 0.5)
			difference = seconds * 1000
		}
		unit = relativeUnit(seconds)
	}
	scale, ok := unitMilliseconds[unit]
	if !ok {
		return "", errors.New("i18n: unsupported relative time unit")
	}
	amount := int64(math.Floor(difference/scale + 0.5))
	tag, formats := findFormats(locale)
	format := formats.Relative[unit]
	if text, found := format.Fixed[strconv.FormatInt(amount, 10)]; found {
		return text, nil
	}
	patterns := format.Future
	if amount < 0 {
		patterns = format.Past
		amount = -amount
	}
	pattern := patterns[GetPluralForm(float64(amount), tag.String())]
	if len(pattern) == 0 {
		pattern = patterns[Other]
	}
	if len(pattern) == 1 {
		return pattern[0], nil
	}
	return pattern[0] + message.NewPrinter(tag).Sprint(number.Decimal(amount)) + pattern[1], nil
}

func relativeUnit(seconds float64) RelativeUnit {
	seconds = math.Abs(seconds)
	switch {
	case seconds < 60:
		return Second
	case seconds < 3600:
		return Minute
	case seconds < 86400:
		return Hour
	case seconds < 2592000:
		return Day
	case seconds < 31536000:
		return Month
	default:
		return Year
	}
}
