package handlebars

import (
	"maps"
	"math"
	"regexp"
	"strconv"
	"unicode/utf16"

	"github.com/mailgun/raymond/v2"
	"github.com/molecule-dev/molecule/go/core/templating"
)

func mergePartialContext(context any, options *raymond.Options) map[string]any {
	fields := make(map[string]any)
	switch value := context.(type) {
	case map[string]any:
		maps.Copy(fields, value)
	case []any:
		for index, item := range value {
			fields[strconv.Itoa(index)] = item
		}
	case string:
		for index, codeUnit := range utf16.Encode([]rune(value)) {
			fields[strconv.Itoa(index)] = string(rune(codeUnit))
		}
	}
	maps.Copy(fields, options.Hash())
	return fields
}

func registerBuiltins(engine *raymond.Template, overrides map[string]templating.Helper, zeroArgLog bool) {
	var logHelper any = func(...any) string { return "" }
	if zeroArgLog {
		logHelper = func(*raymond.Options) string { return "" }
	}
	builtins := map[string]any{
		"if":     conditional(false),
		"unless": conditional(true),
		"with": func(value any, options *raymond.Options) string {
			if templateTruthy(value, true) {
				return options.FnWith(value)
			}
			return options.Inverse()
		},
		"lookup": lookup,
		// Template data can contain private values. Applications may register an
		// explicit log helper when they control what it sends to their logger.
		"log":  logHelper,
		"ifGt": comparison(func(left, right float64) bool { return left > right }),
		"ifLt": comparison(func(left, right float64) bool { return left < right }),
		"ifEq": comparison(func(left, right float64) bool { return left == right }),
		"ifMatchesRegexStr": func(pattern, value string, options *raymond.Options) string {
			if expression, err := regexp.Compile(pattern); err == nil && expression.MatchString(value) {
				return options.Fn()
			}
			return options.Inverse()
		},
	}
	for name, helper := range builtins {
		if overrides[name] == nil {
			engine.RegisterHelper(name, helper)
		}
	}
}

func conditional(invert bool) func(any, *raymond.Options) string {
	return func(value any, options *raymond.Options) string {
		if templateTruthy(value, raymond.IsTrue(options.HashProp("includeZero"))) != invert {
			return options.Fn()
		}
		return options.Inverse()
	}
}

func templateTruthy(value any, includeZero bool) bool {
	switch v := value.(type) {
	case map[string]any:
		return true
	case float64:
		return !math.IsNaN(v) && (v != 0 || includeZero)
	case int:
		return v != 0 || includeZero
	default:
		return raymond.IsTrue(value)
	}
}

func lookup(value any, key string) any {
	switch object := value.(type) {
	case map[string]any:
		return object[key]
	case []any:
		if key == "length" {
			return len(object)
		}
		if index, err := strconv.Atoi(key); err == nil && index >= 0 && index < len(object) && strconv.Itoa(index) == key {
			return object[index]
		}
	case string:
		if object == "" {
			return object
		}
		characters := utf16.Encode([]rune(object))
		if key == "length" {
			return len(characters)
		}
		if index, err := strconv.Atoi(key); err == nil && index >= 0 && index < len(characters) && strconv.Itoa(index) == key {
			return string(rune(characters[index]))
		}
	case bool, int, float64:
		if !templateTruthy(value, false) {
			return value
		}
	}
	return nil
}

func comparison(compare func(float64, float64) bool) func(any, any, *raymond.Options) string {
	return func(left, right any, options *raymond.Options) string {
		lhs, lhsOK := templateNumber(left)
		rhs, rhsOK := templateNumber(right)
		if lhsOK && rhsOK && compare(lhs, rhs) {
			return options.Fn()
		}
		return options.Inverse()
	}
}

func templateNumber(value any) (float64, bool) {
	switch number := value.(type) {
	case float64:
		return number, true
	case int:
		return float64(number), true
	case string:
		parsed, err := strconv.ParseFloat(number, 64)
		return parsed, err == nil
	case bool:
		if number {
			return 1, true
		}
		return 0, true
	}
	return 0, false
}
