package activityfeed

import (
	"encoding/json"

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
		value, problems := validation.StringField(fields[field.name], field.name, 1, maxFieldLength)
		if value != nil {
			*field.target = *value
		}
		issues = append(issues, problems...)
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
	position, issues := validation.StringField(fields["upToId"], "upToId", 1, maxFieldLength)
	if len(issues) > 0 {
		return "", issues
	}
	return *position, nil
}

func eventFields(raw json.RawMessage) (map[string]json.RawMessage, []validation.Issue) {
	var fields map[string]json.RawMessage
	kind := validation.JSONType(raw)
	if kind != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{invalidField("", "object", kind)}
	}
	return fields, nil
}

func invalidField(field, expected, received string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
}
