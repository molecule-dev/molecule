package readings

import (
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"strconv"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeInput validates the wire schema and retains only the resource fields.
func DecodeInput(raw json.RawMessage) (Input, []validation.Issue) {
	var fields map[string]json.RawMessage
	if !decodeObject(raw, &fields) {
		return Input{}, []validation.Issue{typeIssue("", "object", validation.JSONType(raw))}
	}
	var input Input
	var issues []validation.Issue
	for _, field := range []struct {
		name string
		max  int
		out  *string
	}{{"sensor_id", 120, &input.SensorID}, {"metric", 80, &input.Metric}} {
		value := fields[field.name]
		if validation.JSONType(value) != "string" {
			issues = append(issues, typeIssue(field.name, "string", validation.JSONType(value)))
			continue
		}
		text, failures := validation.OptionalString(value, field.name, field.max)
		issues = append(issues, failures...)
		if text != nil {
			*field.out = *text
			if *text == "" {
				issues = append(issues, validation.Issue{Field: field.name, Code: "too_small", Message: "Too small: expected string to have >=1 characters"})
			}
		}
	}
	value := fields["value"]
	var number float64
	if validation.JSONType(value) != "number" || json.Unmarshal(value, &number) != nil {
		issues = append(issues, typeIssue("value", "number", validation.JSONType(value)))
	} else {
		input.Value = &number
	}
	if value := fields["unit"]; value != nil {
		unit, failures := validation.OptionalString(value, "unit", 40)
		input.Unit = unit
		issues = append(issues, failures...)
	}
	if value := fields["recorded_at"]; value != nil && (validation.JSONType(value) != "string" || json.Unmarshal(value, &input.RecordedAt) != nil) {
		issues = append(issues, typeIssue("recorded_at", "string", validation.JSONType(value)))
	}
	if value := fields["metadata"]; value != nil && (validation.JSONType(value) != "object" || json.Unmarshal(value, &input.Metadata) != nil) {
		issues = append(issues, typeIssue("metadata", "record", validation.JSONType(value)))
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	return input, nil
}

// DecodeBulk validates every reading before the caller starts the write transaction.
func DecodeBulk(raw json.RawMessage) ([]Input, []validation.Issue) {
	var fields map[string]json.RawMessage
	if !decodeObject(raw, &fields) {
		return nil, []validation.Issue{typeIssue("", "object", validation.JSONType(raw))}
	}
	var batch []json.RawMessage
	if value := fields["readings"]; validation.JSONType(value) != "array" || json.Unmarshal(value, &batch) != nil {
		return nil, []validation.Issue{typeIssue("readings", "array", validation.JSONType(value))}
	}
	if len(batch) < 1 {
		return nil, []validation.Issue{{Field: "readings", Code: "too_small", Message: "Too small: expected array to have >=1 items"}}
	}
	if len(batch) > MaxBulk {
		return nil, []validation.Issue{{Field: "readings", Code: "too_big", Message: "Too big: expected array to have <=10000 items"}}
	}
	input := make([]Input, len(batch))
	var issues []validation.Issue
	for index, raw := range batch {
		reading, problems := DecodeInput(raw)
		input[index] = reading
		for _, problem := range problems {
			path := "readings." + strconv.Itoa(index)
			if problem.Field != "" {
				path += "." + problem.Field
			}
			problem.Field = path
			issues = append(issues, problem)
		}
	}
	if len(issues) != 0 {
		return nil, issues
	}
	return input, nil
}

// DecodeQuery validates the URL representation of the public readings query.
func DecodeQuery(params url.Values) (Query, []validation.Issue) {
	var query Query
	var issues []validation.Issue
	for _, field := range []struct {
		name string
		out  *string
	}{{"sensor_id", &query.SensorID}, {"metric", &query.Metric}, {"from", &query.From}, {"to", &query.To}} {
		if values, ok := params[field.name]; ok {
			if len(values) != 1 {
				issues = append(issues, typeIssue(field.name, "string", "array"))
			} else {
				*field.out = values[0]
			}
		}
	}
	if values, ok := params["granularity"]; ok {
		if len(values) == 1 {
			query.Granularity = Granularity(values[0])
		}
		if query.Granularity != Raw && query.Granularity.seconds() == 0 {
			issues = append(issues, validation.Issue{Field: "granularity", Code: "invalid_value", Message: `Invalid option: expected one of "raw"|"5min"|"hour"|"day"`})
		}
	}
	if values, ok := params["limit"]; ok {
		value := math.NaN()
		if len(values) == 1 {
			value = validation.QueryNumber(values[0])
		}
		switch {
		case math.IsNaN(value):
			issues = append(issues, typeIssue("limit", "number", "NaN"))
		case math.IsInf(value, 0):
			issues = append(issues, typeIssue("limit", "number", "Infinity"))
		case math.Trunc(value) != value:
			issues = append(issues, typeIssue("limit", "int", "number"))
		case value < 1:
			issues = append(issues, validation.Issue{Field: "limit", Code: "too_small", Message: "Too small: expected number to be >=1"})
		case value > MaxBulk:
			issues = append(issues, validation.Issue{Field: "limit", Code: "too_big", Message: fmt.Sprintf("Too big: expected number to be <=%d", MaxBulk)})
		default:
			query.Limit = int(value)
		}
	}
	if len(issues) != 0 {
		return Query{}, issues
	}
	return query, nil
}

func decodeObject(raw json.RawMessage, fields *map[string]json.RawMessage) bool {
	return validation.JSONType(raw) == "object" && json.Unmarshal(raw, fields) == nil
}

func typeIssue(field, expected, actual string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + actual}
}
