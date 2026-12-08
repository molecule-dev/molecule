package axiomwire

import (
	"encoding/json"
	"errors"
	"math"
	"math/big"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var numericDelay = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)

// RetryAfter reads delta seconds or a date and caps the result at one minute.
func RetryAfter(raw string, now time.Time) *time.Duration {
	raw = strings.TrimSpace(raw)
	var delay time.Duration
	if numericDelay.MatchString(raw) {
		seconds, err := strconv.ParseFloat(raw, 64)
		if err != nil || math.IsInf(seconds, 0) {
			return nil
		}
		delay = time.Duration(min(60, seconds) * float64(time.Second))
	} else {
		date, err := http.ParseTime(raw)
		if err != nil {
			date, err = time.Parse(time.RFC3339, raw)
			if err != nil {
				return nil
			}
		}
		delay = min(time.Minute, max(0, date.Sub(now)))
	}
	return &delay
}

var errUnserializable = errors.New("axiom: event cannot be serialized")

type objectIdentity struct {
	typ reflect.Type
	id  uintptr
}

// SafeStringify encodes telemetry with explicit representations for errors,
// large integers, circular references, and values JSON cannot represent.
func SafeStringify(value any) (data []byte, err error) {
	defer func() {
		if recover() != nil {
			data, err = nil, errUnserializable
		}
	}()
	data, err = json.Marshal(normalize(reflect.ValueOf(value), make(map[objectIdentity]bool), 0))
	if err != nil {
		return nil, errUnserializable
	}
	return data, nil
}

func normalize(value reflect.Value, seen map[objectIdentity]bool, depth int) any {
	if !value.IsValid() {
		return nil
	}
	if depth > 256 {
		panic(errUnserializable)
	}
	if value.Kind() == reflect.Interface {
		return normalize(value.Elem(), seen, depth+1)
	}
	switch value.Kind() {
	case reflect.Pointer, reflect.Map, reflect.Slice:
		if value.IsNil() {
			return nil
		}
		// Empty slices can share backing storage despite having separate identities.
		if value.Kind() != reflect.Slice || value.Len() > 0 {
			id := objectIdentity{value.Type(), uintptr(value.UnsafePointer())}
			if seen[id] {
				return "[Circular]"
			}
			seen[id] = true
		}
	}
	switch field := value.Interface().(type) {
	case *big.Int:
		return field.String()
	case big.Int:
		return field.String()
	case error:
		result := map[string]any{"name": "Error", "message": field.Error()}
		if traced, ok := field.(interface{ StackTrace() string }); ok {
			if stack := traced.StackTrace(); stack != "" {
				result["stack"] = stack
			}
		}
		if cause := errors.Unwrap(field); cause != nil {
			result["cause"] = normalize(reflect.ValueOf(cause), seen, depth+1)
		}
		return result
	case json.Marshaler, []byte:
		return field
	}
	switch value.Kind() {
	case reflect.Pointer:
		return normalize(value.Elem(), seen, depth+1)
	case reflect.Map:
		if value.Type().Key().Kind() == reflect.String {
			fields := make(map[string]any, value.Len())
			keys := value.MapKeys()
			slices.SortFunc(keys, func(left, right reflect.Value) int { return strings.Compare(left.String(), right.String()) })
			for _, key := range keys {
				fields[key.String()] = normalize(value.MapIndex(key), seen, depth+1)
			}
			return fields
		}
	case reflect.Array, reflect.Slice:
		items := make([]any, value.Len())
		for i := range items {
			items[i] = normalize(value.Index(i), seen, depth+1)
		}
		return items
	case reflect.Float32, reflect.Float64:
		if number := value.Float(); math.IsNaN(number) || math.IsInf(number, 0) {
			return nil
		}
	}
	return value.Interface()
}
