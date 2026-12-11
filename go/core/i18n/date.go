package i18n

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

// DateStyle selects the detail shown in localized dates and times.
type DateStyle string

const (
	Full   DateStyle = "full"
	Long   DateStyle = "long"
	Medium DateStyle = "medium"
	Short  DateStyle = "short"
)

// DateFormatOptions controls how dates and times appear in the backend's UTC clock.
// Format can supply a custom Go time layout. Relative uses localized relative time.
type DateFormatOptions struct {
	DateStyle, TimeStyle DateStyle
	Format               string
	Relative             bool
	Now                  time.Time
}

type dateFormats struct {
	Calendar string
	Layouts  map[string]struct{ Current, Ancient [][]string }
	Dates    map[DateStyle]struct{ Day, Month, Weekday []string }
	Times    map[DateStyle]struct{ Hour, DayPeriod []string }
}

// FormatDate renders a date and time using the active locale.
func (p *Memory) FormatDate(when time.Time, options DateFormatOptions) (string, error) {
	return FormatDate(when, p.Locale(), options)
}

// FormatDate renders date and time styles using the requested locale.
func FormatDate(when time.Time, locale string, options DateFormatOptions) (string, error) {
	if options.Relative {
		return FormatRelativeTime(when, locale, RelativeTimeOptions{Now: options.Now})
	}
	when = when.UTC()
	if options.Format != "" {
		return when.Format(options.Format), nil
	}
	_, formats := findFormats(locale)
	return formats.Date.format(when, options, formats.Number.Digits)
}

func (formats dateFormats) format(when time.Time, options DateFormatOptions, digits [10]string) (string, error) {
	layout, ok := formats.Layouts[string(options.DateStyle)+"/"+string(options.TimeStyle)]
	if !ok {
		return "", errors.New("i18n: unsupported date or time style")
	}
	parts := layout.Current
	if when.Year() <= 0 {
		parts = layout.Ancient
	}
	year, month, day := calendarDate(when, formats.Calendar)
	dateValues := formats.Dates[options.DateStyle]
	timeValues := formats.Times[options.TimeStyle]
	var result strings.Builder
	for _, part := range parts {
		var values []string
		var index int
		switch part[0] {
		case "literal", "timeZoneName", "era":
			result.WriteString(part[1])
			continue
		case "year":
			value := year
			if value <= 0 && formats.Calendar == "gregory" {
				value = 1 - value
			}
			if part[1] == "2" {
				value %= 100
			}
			appendDateNumber(&result, value, part[1] == "2", digits)
			continue
		case "month":
			values, index = dateValues.Month, int(month-1)
		case "day":
			values, index = dateValues.Day, int(day-1)
		case "weekday":
			values, index = dateValues.Weekday, int(when.Weekday())
		case "hour":
			values, index = timeValues.Hour, when.Hour()
		case "dayPeriod":
			values, index = timeValues.DayPeriod, when.Hour()
		case "minute":
			appendDateNumber(&result, int64(when.Minute()), part[1] == "2", digits)
			continue
		case "second":
			appendDateNumber(&result, int64(when.Second()), part[1] == "2", digits)
			continue
		default:
			return "", errors.New("i18n: unsupported embedded date component")
		}
		if index < 0 || index >= len(values) || values[index] == "" {
			return "", errors.New("i18n: embedded date value is unavailable")
		}
		result.WriteString(values[index])
	}
	return result.String(), nil
}

func appendDateNumber(result *strings.Builder, value int64, pad bool, digits [10]string) {
	raw := strconv.FormatInt(value, 10)
	if value < 0 {
		result.WriteByte('-')
		raw = strings.TrimPrefix(raw, "-")
	}
	if pad && len(raw) == 1 {
		result.WriteString(digits[0])
	}
	for index := range len(raw) {
		result.WriteString(digits[raw[index]-'0'])
	}
}

var gregorianCutover = time.Date(1582, 10, 15, 0, 0, 0, 0, time.UTC)
var persianEpoch = time.Date(622, 3, 21, 0, 0, 0, 0, time.UTC)

func calendarDate(when time.Time, calendar string) (year, month, day int64) {
	days := floorDiv(when.Unix(), 86400)
	if calendar == "persian" {
		return persianDate(days - floorDiv(persianEpoch.Unix(), 86400))
	}
	if calendar == "buddhist" && when.Before(gregorianCutover) {
		year, month, day = julianDate(days + 2440588)
	} else {
		y, m, d := when.Date()
		year, month, day = int64(y), int64(m), int64(d)
	}
	if calendar == "buddhist" {
		year += 543
	}
	return year, month, day
}

// persianDate converts epoch days using ICU's arithmetic 33-year Persian calendar.
func persianDate(days int64) (year, month, day int64) {
	year = 1 + floorDiv(33*days+3, 12053)
	dayInYear := days - (365*(year-1) + floorDiv(8*year+21, 33))
	if dayInYear < 186 {
		return year, dayInYear/31 + 1, dayInYear%31 + 1
	}
	return year, (dayInYear-186)/30 + 7, (dayInYear-186)%30 + 1
}

// julianDate converts a Julian day number to the civil date before the Gregorian cutover.
func julianDate(julianDay int64) (year, month, day int64) {
	days := julianDay + 32082
	years := floorDiv(4*days+3, 1461)
	dayInYear := days - floorDiv(1461*years, 4)
	months := floorDiv(5*dayInYear+2, 153)
	return years - 4800 + floorDiv(months, 10), months + 3 - 12*floorDiv(months, 10),
		dayInYear - floorDiv(153*months+2, 5) + 1
}

func floorDiv(value, divisor int64) int64 {
	quotient := value / divisor
	if value%divisor < 0 {
		quotient--
	}
	return quotient
}
