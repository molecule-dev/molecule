package activityfeed

import (
	"encoding/json"
	"fmt"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const maxFieldLength = 255

// DecodeEvent validates the public event payload. Actor identity comes from the session.
func DecodeEvent(raw json.RawMessage) (Input, []validation.Issue) {
	fields, issues := eventFields(raw)
	if len(issues) > 0 {
		return Input{}, issues
	}
	var input Input
	for _, field := range []struct {
		name   string
		target *string
	}{{"action", &input.Action}, {"resourceType", &input.ResourceType}, {"resourceId", &input.ResourceID}} {
		value, issue := eventText(fields[field.name], field.name)
		*field.target = value
		if issue != nil {
			issues = append(issues, *issue)
		}
	}
	if metadata, present := fields["metadata"]; present {
		kind := validation.JSONType(metadata)
		if kind != "object" || json.Unmarshal(metadata, &input.Metadata) != nil {
			issues = append(issues, invalidField("metadata", "record", kind))
		}
	}
	if len(issues) > 0 {
		return Input{}, issues
	}
	return input, nil
}

// DecodeReadPosition validates the public mark-seen payload.
func DecodeReadPosition(raw json.RawMessage) (string, []validation.Issue) {
	fields, issues := eventFields(raw)
	if len(issues) > 0 {
		return "", issues
	}
	position, issue := eventText(fields["upToId"], "upToId")
	if issue != nil {
		return "", []validation.Issue{*issue}
	}
	return position, nil
}

func eventFields(raw json.RawMessage) (map[string]json.RawMessage, []validation.Issue) {
	var fields map[string]json.RawMessage
	kind := validation.JSONType(raw)
	if kind != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{invalidField("", "object", kind)}
	}
	return fields, nil
}

func eventText(raw json.RawMessage, field string) (string, *validation.Issue) {
	var value string
	kind := validation.JSONType(raw)
	if kind != "string" || json.Unmarshal(raw, &value) != nil {
		issue := invalidField(field, "string", kind)
		return "", &issue
	}
	switch length := utf8.RuneCountInString(value); {
	case length == 0:
		return "", &validation.Issue{Field: field, Code: "too_small", Message: "Too small: expected string to have >=1 characters"}
	case length > maxFieldLength:
		return "", &validation.Issue{Field: field, Code: "too_big", Message: fmt.Sprintf("Too big: expected string to have <=%d characters", maxFieldLength)}
	}
	return value, nil
}

func invalidField(field, expected, received string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
}
