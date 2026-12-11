// Package pdftemplate fills PDF markup with escaped application values.
package pdftemplate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"math"
	"reflect"
	"regexp"
	"strconv"
	"strings"
)

const MaxHTMLBytes = 2 << 20

var ErrLimit = errors.New("pdf: populated template exceeds the size limit")

func Pattern(open, close string) (*regexp.Regexp, error) {
	if open == "" {
		open = "{{"
	}
	if close == "" {
		close = "}}"
	}
	if len(open) > 32 || len(close) > 32 {
		return nil, errors.New("pdf: invalid template delimiters")
	}
	return regexp.Compile(regexp.QuoteMeta(open) + `\s*(\w+(?:\.\w+)*)\s*` + regexp.QuoteMeta(close))
}

func Fill(ctx context.Context, pattern *regexp.Regexp, template string, values map[string]any) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if len(template) > MaxHTMLBytes {
		return "", ErrLimit
	}
	var output strings.Builder
	end := 0
	for _, match := range pattern.FindAllStringSubmatchIndex(template, -1) {
		key := template[match[2]:match[3]]
		value := reflect.ValueOf(values)
		for part := range strings.SplitSeq(key, ".") {
			value = property(value, part)
		}
		remaining := MaxHTMLBytes - output.Len() - (match[0] - end)
		if remaining < 0 {
			return "", ErrLimit
		}
		var replacement strings.Builder
		if err := stringify(value, &replacement, remaining, 0); err != nil {
			return "", err
		}
		output.WriteString(template[end:match[0]])
		output.WriteString(replacement.String())
		end = match[1]
	}
	if output.Len()+len(template)-end > MaxHTMLBytes {
		return "", ErrLimit
	}
	output.WriteString(template[end:])
	return output.String(), nil
}

func dereference(value reflect.Value) reflect.Value {
	for range 32 {
		switch value.Kind() {
		case reflect.Interface, reflect.Pointer:
			value = value.Elem()
		default:
			return value
		}
	}
	return reflect.Value{}
}

func property(value reflect.Value, key string) reflect.Value {
	value = dereference(value)
	switch value.Kind() {
	case reflect.Map:
		if value.Type().Key().Kind() == reflect.String {
			return value.MapIndex(reflect.ValueOf(key).Convert(value.Type().Key()))
		}
	case reflect.Array, reflect.Slice:
		if value.Kind() == reflect.Slice && value.IsNil() {
			break
		}
		if key == "length" {
			return reflect.ValueOf(value.Len())
		}
		if index, err := strconv.Atoi(key); err == nil && index >= 0 && index < value.Len() && strconv.Itoa(index) == key {
			return value.Index(index)
		}
	}
	return reflect.Value{}
}

func stringify(value reflect.Value, output *strings.Builder, budget, depth int) error {
	if depth > 32 || output.Len() > budget {
		return ErrLimit
	}
	value = dereference(value)
	var text string
	switch value.Kind() {
	case reflect.Invalid:
		return nil
	case reflect.String:
		text = value.String()
	case reflect.Bool:
		text = strconv.FormatBool(value.Bool())
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		text = strconv.FormatInt(value.Int(), 10)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		text = strconv.FormatUint(value.Uint(), 10)
	case reflect.Float32, reflect.Float64:
		decimal := value.Float()
		switch {
		case decimal == 0:
			text = "0"
		case math.IsNaN(decimal):
			text = "NaN"
		case math.IsInf(decimal, 1):
			text = "Infinity"
		case math.IsInf(decimal, -1):
			text = "-Infinity"
		default:
			var number any = decimal
			if value.Kind() == reflect.Float32 {
				number = float32(decimal)
			}
			formatted, _ := json.Marshal(number)
			text = string(formatted)
		}
	case reflect.Map:
		if value.IsNil() {
			return nil
		}
		text = "[object Object]"
	case reflect.Array, reflect.Slice:
		for index := range value.Len() {
			if index > 0 {
				if output.Len() >= budget {
					return ErrLimit
				}
				output.WriteByte(',')
			}
			if err := stringify(value.Index(index), output, budget, depth+1); err != nil {
				return err
			}
		}
		return nil
	default:
		text = fmt.Sprint(value.Interface())
	}
	if len(text) > budget-output.Len() {
		return ErrLimit
	}
	escaped := html.EscapeString(text)
	if len(escaped) > budget-output.Len() {
		return ErrLimit
	}
	output.WriteString(escaped)
	return nil
}
