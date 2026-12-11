package validation

import (
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

// IntegerBounds describes a required lower bound and optional nonzero upper bound.
type IntegerBounds struct {
	Min, Max     int
	ExclusiveMin bool
}

// BoundedInteger applies JavaScript safe integer checks and caller-supplied bounds.
func BoundedInteger(field string, number float64, bounds IntegerBounds) (int, []Issue) {
	value, issues := BoundedInt64(field, number, bounds)
	if len(issues) != 0 {
		return 0, issues
	}
	if value < int64(math.MinInt) || value > int64(math.MaxInt) {
		return 0, []Issue{{Field: field, Code: "invalid_type", Message: "Number exceeds this platform's integer range"}}
	}
	return int(value), nil
}

// BoundedInt64 checks the same wire integers for fields that use a fixed-width Go type.
func BoundedInt64(field string, number float64, bounds IntegerBounds) (int64, []Issue) {
	const largestSafeInteger = 9007199254740991
	issue := func(code, message string) Issue { return Issue{Field: field, Code: code, Message: message} }
	switch {
	case math.IsNaN(number):
		return 0, []Issue{issue("invalid_type", "Invalid input: expected number, received NaN")}
	case math.IsInf(number, 1):
		return 0, []Issue{issue("invalid_type", "Invalid input: expected number, received Infinity")}
	case math.IsInf(number, -1):
		return 0, []Issue{issue("invalid_type", "Invalid input: expected number, received -Infinity")}
	case math.Trunc(number) != number:
		return 0, []Issue{issue("invalid_type", "Invalid input: expected int, received number")}
	}
	var issues []Issue
	if number < -largestSafeInteger {
		issues = append(issues, issue("too_small", "Too small: expected int to be >=-9007199254740991"))
	}
	if number > largestSafeInteger {
		issues = append(issues, issue("too_big", "Too big: expected int to be <=9007199254740991"))
	}
	if number < float64(bounds.Min) || bounds.ExclusiveMin && number == float64(bounds.Min) {
		relation := ">="
		if bounds.ExclusiveMin {
			relation = ">"
		}
		issues = append(issues, issue("too_small", fmt.Sprintf("Too small: expected number to be %s%d", relation, bounds.Min)))
	}
	if bounds.Max > 0 && number > float64(bounds.Max) {
		issues = append(issues, issue("too_big", fmt.Sprintf("Too big: expected number to be <=%d", bounds.Max)))
	}
	if len(issues) != 0 {
		return 0, issues
	}
	return int64(number), nil
}

// JavaScriptWhitespace reports whether ECMAScript trims the character.
func JavaScriptWhitespace(value rune) bool {
	return value >= '\t' && value <= '\r' || value >= '\u2000' && value <= '\u200a' ||
		strings.ContainsRune(" \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff", value)
}

// QueryDecimalPrefix parses the leading signed decimal of an HTTP query value.
// Absent digits produce zero and overflow is bounded by the platform integer range.
func QueryDecimalPrefix(raw string) int {
	value, _ := QueryDecimalPrefixValue(raw)
	return value
}

// QueryDecimalPrefixValue distinguishes an absent number from an explicit zero.
func QueryDecimalPrefixValue(raw string) (int, bool) {
	value := strings.TrimLeftFunc(raw, JavaScriptWhitespace)
	start := 0
	if strings.HasPrefix(value, "+") || strings.HasPrefix(value, "-") {
		start = 1
	}
	end := start
	for end < len(value) && value[end] >= '0' && value[end] <= '9' {
		end++
	}
	if end == start {
		return 0, false
	}
	integer, _ := strconv.ParseInt(value[:end], 10, strconv.IntSize)
	return int(integer), true
}

var decimalQueryNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// QueryNumber implements JavaScript Number coercion for one HTTP query value.
func QueryNumber(raw string) float64 {
	raw = strings.TrimFunc(raw, JavaScriptWhitespace)
	switch raw {
	case "":
		return 0
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if strings.ContainsRune(raw, '_') {
		return math.NaN()
	}
	if len(raw) > 2 && raw[0] == '0' {
		base := 0
		switch raw[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			digits := raw[2:]
			if !strings.HasPrefix(digits, "+") && !strings.HasPrefix(digits, "-") {
				if value, ok := new(big.Int).SetString(digits, base); ok {
					number, _ := value.Float64()
					return number
				}
			}
			return math.NaN()
		}
	}
	if !decimalQueryNumber.MatchString(raw) {
		return math.NaN()
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil && !math.IsInf(value, 0) {
		return math.NaN()
	}
	return value
}
