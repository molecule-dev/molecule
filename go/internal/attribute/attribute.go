// Package attribute compares scalar JSON values without string coercion.
package attribute

import (
	"encoding/json"
	"reflect"
)

func Equal(left, right any) bool {
	if a, ok := Number(left); ok {
		b, ok := Number(right)
		return ok && a == b
	}
	switch left := left.(type) {
	case nil:
		return right == nil
	case string:
		right, ok := right.(string)
		return ok && left == right
	case bool:
		right, ok := right.(bool)
		return ok && left == right
	default:
		// Containers decoded from separate documents have distinct identities.
		return false
	}
}

func Number(input any) (float64, bool) {
	if value, ok := input.(json.Number); ok {
		n, err := value.Float64()
		return n, err == nil
	}
	value := reflect.ValueOf(input)
	switch value.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(value.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(value.Uint()), true
	case reflect.Float32, reflect.Float64:
		return value.Float(), true
	default:
		return 0, false
	}
}
