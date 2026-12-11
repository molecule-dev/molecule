package thread

import (
	"encoding/json"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const (
	maxTitleLength     = 500
	maxReferenceLength = 255
	maxMessageLength   = 10_000
)

// DecodeCreate validates a thread body and strips fields the caller cannot set.
func DecodeCreate(raw json.RawMessage) (Create, []validation.Issue) {
	fields, issues := requestObject(raw)
	if len(issues) != 0 {
		return Create{}, issues
	}
	title, issues := validation.StringField(fields["title"], "title", 1, maxTitleLength)
	resourceType, typeIssues := optionalString(fields, "resourceType", maxReferenceLength)
	resourceID, idIssues := optionalString(fields, "resourceId", maxReferenceLength)
	issues = append(append(issues, typeIssues...), idIssues...)
	if len(issues) != 0 {
		return Create{}, issues
	}
	return Create{Title: *title, ResourceType: resourceType, ResourceID: resourceID}, nil
}

// DecodeUpdate validates a patch while preserving omitted fields.
func DecodeUpdate(raw json.RawMessage) (Update, []validation.Issue) {
	fields, issues := requestObject(raw)
	if len(issues) != 0 {
		return Update{}, issues
	}
	title, issues := optionalString(fields, "title", maxTitleLength)
	var closed *bool
	if value, exists := fields["closed"]; exists {
		var parsed bool
		if validation.JSONType(value) == "boolean" && json.Unmarshal(value, &parsed) == nil {
			closed = &parsed
		} else {
			issues = append(issues, invalidType("closed", "boolean", value))
		}
	}
	if len(issues) != 0 {
		return Update{}, issues
	}
	return Update{Title: title, Closed: closed}, nil
}

// DecodeMessage validates the shared message creation and update body.
func DecodeMessage(raw json.RawMessage) (string, []validation.Issue) {
	fields, issues := requestObject(raw)
	if len(issues) != 0 {
		return "", issues
	}
	body, issues := validation.StringField(fields["body"], "body", 1, maxMessageLength)
	if len(issues) != 0 {
		return "", issues
	}
	return *body, nil
}

func requestObject(raw json.RawMessage) (map[string]json.RawMessage, []validation.Issue) {
	var fields map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{invalidType("", "object", raw)}
	}
	return fields, nil
}

func optionalString(fields map[string]json.RawMessage, field string, maximum int) (*string, []validation.Issue) {
	if raw, exists := fields[field]; exists {
		return validation.StringField(raw, field, 1, maximum)
	}
	return nil, nil
}

func invalidType(field, expected string, raw json.RawMessage) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type",
		Message: "Invalid input: expected " + expected + ", received " + validation.JSONType(raw)}
}
