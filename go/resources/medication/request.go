package medication

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type requestFields map[string]json.RawMessage

var clockShape = regexp.MustCompile(`^\d{2}:\d{2}$`)

// DecodeSchedule validates the canonical create or update wire fields.
func DecodeSchedule(body json.RawMessage, create bool) (Input, []validation.Issue) {
	var input Input
	fields, issues := objectFields(body)
	if len(issues) != 0 {
		return input, issues
	}
	issues = append(issues, stringField(fields, "name", 255, create, false, true)...)
	issues = append(issues, stringField(fields, "generic_name", 255, false, true, false)...)
	issues = append(issues, stringField(fields, "dosage", 80, create, false, true)...)
	issues = append(issues, stringField(fields, "unit", 40, false, true, false)...)
	issues = append(issues, enumField(fields, "frequency", medicationFrequencies)...)
	issues = append(issues, clockFields(fields["times_of_day"])...)
	issues = append(issues, stringField(fields, "start_date", -1, false, true, false)...)
	issues = append(issues, stringField(fields, "end_date", -1, false, true, false)...)
	issues = append(issues, stringField(fields, "notes", 2000, false, true, false)...)
	keys := []string{"name", "generic_name", "dosage", "unit", "frequency", "times_of_day", "start_date", "end_date", "notes"}
	if !create {
		if value := fields["is_active"]; value != nil && validation.JSONType(value) != "boolean" {
			issues = append(issues, typeIssue("is_active", "boolean", value))
		}
		keys = append(keys, "is_active")
	}
	issues = decodeValidFields(fields, keys, &input, issues)
	return input, issues
}

// DecodeLog validates only fields accepted by the dose log endpoint.
func DecodeLog(body json.RawMessage) (LogInput, []validation.Issue) {
	var input LogInput
	fields, issues := objectFields(body)
	if len(issues) != 0 {
		return input, issues
	}
	issues = append(issues, stringField(fields, "taken_at", -1, false, false, false)...)
	issues = append(issues, enumField(fields, "status", logStatuses)...)
	issues = append(issues, stringField(fields, "notes", 2000, false, true, false)...)
	issues = decodeValidFields(fields, []string{"taken_at", "status", "notes"}, &input, issues)
	return input, issues
}

func objectFields(body json.RawMessage) (requestFields, []validation.Issue) {
	var fields requestFields
	if validation.JSONType(body) != "object" || json.Unmarshal(body, &fields) != nil {
		return nil, []validation.Issue{typeIssue("", "object", body)}
	}
	return fields, nil
}

func decodeValidFields(fields requestFields, keys []string, input any, issues []validation.Issue) []validation.Issue {
	if len(issues) != 0 {
		return issues
	}
	known := make(requestFields, len(keys))
	for _, key := range keys {
		if value := fields[key]; value != nil {
			known[key] = value
		}
	}
	encoded, err := json.Marshal(known)
	if err != nil || json.Unmarshal(encoded, input) != nil {
		return []validation.Issue{{Code: "custom", Message: "Invalid input"}}
	}
	return nil
}

func stringField(fields requestFields, name string, maximum int, required, nullable, nonempty bool) []validation.Issue {
	value := fields[name]
	kind := validation.JSONType(value)
	if kind == "undefined" && !required || kind == "null" && nullable {
		return nil
	}
	var issues []validation.Issue
	var size int
	unit := "characters"
	switch kind {
	case "string":
		var text string
		if json.Unmarshal(value, &text) != nil {
			return []validation.Issue{typeIssue(name, "string", value)}
		}
		size = utf8.RuneCountInString(text)
	case "array":
		issues = append(issues, typeIssue(name, "string", value))
		var items []json.RawMessage
		if json.Unmarshal(value, &items) != nil {
			return issues
		}
		size, unit = len(items), "items"
	default:
		return []validation.Issue{typeIssue(name, "string", value)}
	}
	if nonempty && size == 0 {
		issues = append(issues, validation.Issue{Field: name, Code: "too_small", Message: fmt.Sprintf("Too small: expected %s to have >=1 %s", kind, unit)})
	}
	if maximum >= 0 && size > maximum {
		issues = append(issues, validation.Issue{Field: name, Code: "too_big", Message: fmt.Sprintf("Too big: expected %s to have <=%d %s", kind, maximum, unit)})
	}
	return issues
}

func enumField(fields requestFields, name string, options []string) []validation.Issue {
	value := fields[name]
	if value == nil {
		return nil
	}
	var chosen string
	_ = json.Unmarshal(value, &chosen)
	quoted := make([]string, 0, len(options))
	for _, option := range options {
		if option == chosen {
			return nil
		}
		quoted = append(quoted, strconv.Quote(option))
	}
	return []validation.Issue{{Field: name, Code: "invalid_value", Message: "Invalid option: expected one of " + strings.Join(quoted, "|")}}
}

func clockFields(value json.RawMessage) []validation.Issue {
	if value == nil {
		return nil
	}
	var times []json.RawMessage
	if validation.JSONType(value) != "array" || json.Unmarshal(value, &times) != nil {
		return []validation.Issue{typeIssue("times_of_day", "array", value)}
	}
	var issues []validation.Issue
	for index, raw := range times {
		name := "times_of_day." + strconv.Itoa(index)
		var text string
		if validation.JSONType(raw) != "string" || json.Unmarshal(raw, &text) != nil {
			issues = append(issues, typeIssue(name, "string", raw))
		} else if !clockShape.MatchString(text) {
			issues = append(issues, validation.Issue{Field: name, Code: "invalid_format", Message: `Invalid string: must match pattern /^\d{2}:\d{2}$/`})
		}
	}
	return issues
}

func typeIssue(field, expect string, raw json.RawMessage) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expect + ", received " + validation.JSONType(raw)}
}
