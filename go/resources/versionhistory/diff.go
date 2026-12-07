package versionhistory

import (
	"bytes"
	"encoding/json"
	"reflect"
)

type FieldChange struct {
	Before json.RawMessage `json:"before,omitempty"`
	After  json.RawMessage `json:"after,omitempty"`
}

type Changes map[string]FieldChange

// Diff reports shallow field changes, comparing nested JSON values structurally.
// Scalar and array roots use the synthetic $value key.
func Diff(before, after json.RawMessage) (Changes, error) {
	var beforeValue, afterValue any
	if err := json.Unmarshal(after, &afterValue); err != nil {
		return nil, ErrInvalidSnapshot
	}
	if before != nil {
		if err := json.Unmarshal(before, &beforeValue); err != nil {
			return nil, ErrInvalidSnapshot
		}
	}
	changes := make(Changes)
	var newFields, oldFields map[string]json.RawMessage
	_, afterObject := afterValue.(map[string]any)
	_, beforeObject := beforeValue.(map[string]any)
	if beforeValue == nil {
		if afterObject {
			_ = json.Unmarshal(after, &newFields)
			for key, field := range newFields {
				changes[key] = FieldChange{After: field}
			}
		} else {
			changes["$value"] = FieldChange{After: bytes.Clone(after)}
		}
		return changes, nil
	}
	if !beforeObject || !afterObject {
		if !reflect.DeepEqual(beforeValue, afterValue) {
			changes["$value"] = FieldChange{Before: bytes.Clone(before), After: bytes.Clone(after)}
		}
		return changes, nil
	}
	_ = json.Unmarshal(before, &oldFields)
	_ = json.Unmarshal(after, &newFields)
	old := beforeValue.(map[string]any)
	next := afterValue.(map[string]any)
	for key, value := range old {
		if newValue, present := next[key]; !present || !reflect.DeepEqual(value, newValue) {
			changes[key] = FieldChange{Before: oldFields[key], After: newFields[key]}
		}
	}
	for key, value := range newFields {
		if _, present := oldFields[key]; !present {
			changes[key] = FieldChange{After: value}
		}
	}
	return changes, nil
}
