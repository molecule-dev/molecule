package structured

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/logger"
)

// ContextFields converts a string-keyed context object to sorted logger fields.
func ContextFields(value any) ([]logger.Field, bool) {
	source := reflect.ValueOf(value)
	if source.Kind() != reflect.Map || source.IsNil() || source.Type().Key().Kind() != reflect.String {
		return nil, false
	}
	fields := make(map[string]any, source.Len())
	iter := source.MapRange()
	for iter.Next() {
		fields[iter.Key().String()] = iter.Value().Interface()
	}
	result := make([]logger.Field, 0, len(fields))
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		result = append(result, logger.Field{Key: name, Value: fields[name]})
	}
	return result, true
}

// ErrorValue gets the structured representation of an error value.
func ErrorValue(value any) (*Error, bool) {
	failure, ok := value.(error)
	if !ok {
		return nil, false
	}
	ref := reflect.ValueOf(failure)
	if ref.Kind() == reflect.Pointer && ref.IsNil() {
		return nil, false
	}
	return &Error{Type: reflect.TypeOf(failure).String(), Message: failure.Error(), Stack: stackOf(failure)}, true
}

var decimalPrefix = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`)
var integerPrefix = regexp.MustCompile(`^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)`)

// ConsoleArguments formats console-style substitutions and preserves extra arguments.
func ConsoleArguments(args ...any) string {
	var result strings.Builder
	if len(args) == 0 {
		return ""
	}
	pattern, isString := args[0].(string)
	index := 0
	if isString && len(args) > 1 {
		index++
		for i := 0; i < len(pattern); i++ {
			if pattern[i] == '%' && i+1 < len(pattern) {
				verb := pattern[i+1]
				if verb == '%' {
					result.WriteByte('%')
					i++
					continue
				}
				if index < len(args) && strings.ContainsRune("sdifjOoc", rune(verb)) {
					result.WriteString(formatArgument(verb, args[index]))
					index++
					i++
					continue
				}
			}
			result.WriteByte(pattern[i])
		}
	}
	for _, value := range args[index:] {
		if result.Len() != 0 {
			result.WriteByte(' ')
		}
		result.WriteString(formatArgument('s', value))
	}
	return result.String()
}

func formatArgument(verb byte, value any) string {
	switch verb {
	case 'c':
		return ""
	case 'j':
		raw, err := json.Marshal(value)
		if err != nil {
			return "[Circular]"
		}
		return string(raw)
	case 'd', 'i', 'f':
		return numberArgument(verb, value)
	}
	if failure, ok := ErrorValue(value); ok {
		return failure.Message + "\n" + failure.Stack
	}
	if value == nil {
		return "null"
	}
	switch reflect.ValueOf(value).Kind() {
	case reflect.Map, reflect.Array, reflect.Slice, reflect.Struct, reflect.Pointer:
		return string(Encode(value))
	default:
		return fmt.Sprint(value)
	}
}

func numberArgument(verb byte, argument any) string {
	if verb == 'd' {
		switch value := argument.(type) {
		case nil:
			return "0"
		case bool:
			if value {
				return "1"
			}
			return "0"
		}
	}
	kind := reflect.ValueOf(argument).Kind()
	if kind != reflect.String && (kind < reflect.Int || kind > reflect.Float64) {
		return "NaN"
	}
	value := strings.TrimSpace(fmt.Sprint(argument))
	if verb == 'i' {
		value = integerPrefix.FindString(value)
		base := 10
		if strings.HasPrefix(strings.TrimLeft(value, "+-"), "0x") || strings.HasPrefix(strings.TrimLeft(value, "+-"), "0X") {
			base = 0
		}
		if number, err := strconv.ParseInt(value, base, 64); err == nil {
			return strconv.FormatInt(number, 10)
		}
		return "NaN"
	}
	if value == "Infinity" || value == "+Infinity" {
		return "Infinity"
	}
	if value == "-Infinity" {
		return "-Infinity"
	}
	if verb == 'f' {
		value = decimalPrefix.FindString(value)
	} else if value == "" {
		return "0"
	}
	if number, err := strconv.ParseFloat(value, 64); err == nil {
		return strconv.FormatFloat(number, 'g', -1, 64)
	}
	return "NaN"
}
