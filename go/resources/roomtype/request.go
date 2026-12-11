package roomtype

import (
	"encoding/json"
	"math"
	"strconv"
)

type roomFields map[string]json.RawMessage

// DecodeCreate applies the public creation validation order to a JSON object.
func DecodeCreate(data []byte) (Create, error) {
	var input Create
	fields, err := decodeFields(data)
	if err != nil {
		return input, err
	}
	for _, field := range []string{"propertyId", "name", "currency"} {
		var text string
		if json.Unmarshal(fields[field], &text) != nil || !validText(&text) {
			return input, ErrFields
		}
	}
	err = decodeNumbers(fields, true, &input)
	return input, err
}

// DecodeUpdate applies the public update validation order to a JSON object.
func DecodeUpdate(data []byte) (Input, error) {
	var input Input
	fields, err := decodeFields(data)
	if err != nil {
		return input, err
	}
	err = decodeNumbers(fields, false, &input)
	return input, err
}

func decodeFields(data []byte) (roomFields, error) {
	var fields roomFields
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return nil, ErrFields
	}
	return fields, nil
}

func decodeNumbers(fields roomFields, require bool, input any) error {
	for _, rule := range []struct {
		name    string
		minimum float64
		err     error
	}{{"capacity", 1, ErrCapacity}, {"baseRateCents", 0, ErrRate}, {"totalUnits", 0, ErrUnits}} {
		raw, exists := fields[rule.name]
		if !exists && !require {
			continue
		}
		var value *float64
		if json.Unmarshal(raw, &value) != nil || value == nil || *value < rule.minimum || *value > math.MaxInt32 || math.Trunc(*value) != *value {
			return rule.err
		}
		// JavaScript accepts integral decimals and exponents as JSON numbers.
		fields[rule.name] = strconv.AppendInt(nil, int64(*value), 10)
	}
	canonical, err := json.Marshal(fields)
	if err != nil || json.Unmarshal(canonical, input) != nil {
		return ErrFields
	}
	return nil
}
