package sqlite

import (
	"database/sql/driver"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
)

// CoerceParam converts collections into JSON text. Native parameters and driver
// values, including blobs and timestamps, retain their bind types.
func CoerceParam(value any) (any, error) {
	if value == nil {
		return nil, nil
	}
	if _, ok := value.(driver.Valuer); ok {
		return value, nil
	}
	if raw, ok := value.(json.RawMessage); ok {
		if !json.Valid(raw) {
			return nil, errors.New("sqlite: invalid raw JSON parameter")
		}
		return string(raw), nil
	}
	typ := reflect.TypeOf(value)
	switch typ.Kind() {
	case reflect.Slice:
		if typ.Elem().Kind() == reflect.Uint8 {
			return value, nil
		}
		fallthrough
	case reflect.Map, reflect.Array:
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, errors.New("sqlite: parameter could not be encoded as JSON")
		}
		return string(encoded), nil
	default:
		return value, nil
	}
}

// NormalizeValue maps a value from a declared SQLite column to its portable type.
// An unknown declaration or an incompatible stored value is left intact.
func NormalizeValue(declaration string, value any) any {
	switch strings.ToUpper(declaration) {
	case "BOOLEAN", "BOOL":
		switch value := value.(type) {
		case int64:
			return value != 0
		case float64:
			return value != 0
		}
	case "JSON", "JSONB":
		if raw, ok := value.(string); ok {
			var decoded any
			if json.Unmarshal([]byte(raw), &decoded) == nil {
				return decoded
			}
		}
	}
	return value
}
