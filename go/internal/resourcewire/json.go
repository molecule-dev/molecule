package resourcewire

import (
	"encoding/json"
	"errors"
)

// Optional distinguishes an absent request field from one explicitly sent as null.
type Optional[T any] struct {
	Value T
	Set   bool
}

func (field *Optional[T]) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &field.Value); err != nil {
		return err
	}
	field.Set = true
	return nil
}

// DecodeJSON normalizes native database JSON and textual JSON values.
func DecodeJSON[T any](value any) (T, error) {
	var result T
	if value == nil {
		return result, nil
	}
	var data []byte
	switch item := value.(type) {
	case string:
		data = []byte(item)
	case []byte:
		data = item
	default:
		var err error
		data, err = json.Marshal(item)
		if err != nil {
			return result, errors.New("resource: invalid JSON column")
		}
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return result, errors.New("resource: invalid JSON column")
	}
	return result, nil
}

// JSONText serializes non-nil collections for TEXT and JSON database columns.
func JSONText(input any, absent bool) (any, error) {
	if absent {
		return nil, nil
	}
	data, err := json.Marshal(input)
	if err != nil {
		return nil, errors.New("resource: value cannot be encoded as JSON")
	}
	return string(data), nil
}

// RawJSON validates a JSON column projected as SQL text.
func RawJSON(value any) (json.RawMessage, error) {
	raw, ok := value.(string)
	if !ok || !json.Valid([]byte(raw)) {
		return nil, errors.New("resource: invalid JSON projection")
	}
	return json.RawMessage(raw), nil
}
