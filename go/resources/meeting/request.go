package meeting

import (
	"encoding/json"
	"net/url"
	"strconv"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type requestField struct {
	name     string
	max      int
	required bool
	nullable bool
	nonempty bool
}

// DecodeCreate validates and strips unknown fields from the meeting create body.
func DecodeCreate(raw json.RawMessage) (Create, []validation.Issue) {
	return decodeBody[Create](raw, []requestField{
		{name: "title", max: 255, required: true, nonempty: true},
		{name: "description", max: 2000, nullable: true},
		{name: "scheduled_at", nullable: true},
		{name: "attendees"},
	})
}

// DecodeUpdate validates a meeting patch and preserves explicit null values.
func DecodeUpdate(raw json.RawMessage) (Update, []validation.Issue) {
	return decodeBody[Update](raw, []requestField{
		{name: "title", max: 255, nonempty: true},
		{name: "description", max: 2000, nullable: true},
		{name: "status"},
		{name: "scheduled_at", nullable: true},
		{name: "started_at", nullable: true},
		{name: "ended_at", nullable: true},
		{name: "recording_url", nullable: true},
		{name: "transcript", nullable: true},
		{name: "summary", nullable: true},
		{name: "attendees"},
	})
}

// DecodeCreateAction validates an action item body for creation.
func DecodeCreateAction(raw json.RawMessage) (ActionUpdate, []validation.Issue) {
	return decodeAction(raw, true)
}

// DecodeUpdateAction validates an action item patch.
func DecodeUpdateAction(raw json.RawMessage) (ActionUpdate, []validation.Issue) {
	return decodeAction(raw, false)
}

func decodeAction(raw json.RawMessage, create bool) (ActionUpdate, []validation.Issue) {
	fields := []requestField{
		{name: "description", max: 2000, required: create, nonempty: true},
		{name: "assignee", nullable: true},
		{name: "due_date", nullable: true},
		{name: "source_excerpt", nullable: true},
	}
	if !create {
		fields = append(fields, requestField{name: "is_completed"})
	}
	return decodeBody[ActionUpdate](raw, fields)
}

func decodeBody[T any](raw json.RawMessage, schema []requestField) (T, []validation.Issue) {
	var result T
	var body map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &body) != nil {
		return result, []validation.Issue{typeIssue("", "object", raw)}
	}
	var issues []validation.Issue
	known := make(map[string]json.RawMessage, len(schema))
	for _, field := range schema {
		value := body[field.name]
		if len(value) == 0 && !field.required {
			continue
		}
		switch field.name {
		case "attendees":
			attendees, problems := decodeAttendees(value)
			issues = append(issues, problems...)
			if len(problems) == 0 {
				value, _ = json.Marshal(attendees)
			}
		case "status":
			var status Status
			if json.Unmarshal(value, &status) != nil || !status.Valid() {
				issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_value", Message: `Invalid option: expected one of "scheduled"|"in_progress"|"completed"|"cancelled"`})
			}
		case "is_completed":
			if validation.JSONType(value) != "boolean" {
				issues = append(issues, typeIssue(field.name, "boolean", value))
			}
		default:
			issues = append(issues, checkString(value, field)...)
		}
		known[field.name] = value
	}
	if len(issues) != 0 {
		return result, issues
	}
	encoded, err := json.Marshal(known)
	if err != nil || json.Unmarshal(encoded, &result) != nil {
		return result, []validation.Issue{{Code: "custom", Message: "Invalid meeting input"}}
	}
	return result, nil
}

func decodeAttendees(raw json.RawMessage) ([]Attendee, []validation.Issue) {
	var array []json.RawMessage
	if validation.JSONType(raw) != "array" || json.Unmarshal(raw, &array) != nil {
		return nil, []validation.Issue{typeIssue("attendees", "array", raw)}
	}
	result := make([]Attendee, len(array))
	var issues []validation.Issue
	for i, item := range array {
		path := "attendees." + strconv.Itoa(i)
		var entry map[string]json.RawMessage
		if validation.JSONType(item) != "object" || json.Unmarshal(item, &entry) != nil {
			issues = append(issues, typeIssue(path, "object", item))
			continue
		}
		problems := checkString(entry["name"], requestField{name: path + ".name", nonempty: true})
		issues = append(issues, problems...)
		if len(problems) == 0 {
			_ = json.Unmarshal(entry["name"], &result[i].Name)
		}
		if raw, ok := entry["email"]; ok {
			if validation.JSONType(raw) != "string" || json.Unmarshal(raw, &result[i].Email) != nil {
				issues = append(issues, typeIssue(path+".email", "string", raw))
			} else if !validation.IsEmail(result[i].Email, true) {
				issues = append(issues, validation.Issue{Field: path + ".email", Code: "invalid_format", Message: "Invalid email address"})
			}
		}
	}
	return result, issues
}

func checkString(raw json.RawMessage, field requestField) []validation.Issue {
	if kind := validation.JSONType(raw); kind != "string" {
		if kind == "null" && field.nullable {
			return nil
		}
		return []validation.Issue{typeIssue(field.name, "string", raw)}
	}
	limit := field.max
	if limit == 0 {
		limit = len(raw)
	}
	value, issues := validation.OptionalString(raw, field.name, limit)
	if len(issues) != 0 {
		return issues
	}
	if field.nonempty && *value == "" {
		return []validation.Issue{{Field: field.name, Code: "too_small", Message: "Too small: expected string to have >=1 characters"}}
	}
	if field.name == "recording_url" {
		if address, err := url.Parse(*value); err != nil || !address.IsAbs() {
			return []validation.Issue{{Field: field.name, Code: "invalid_format", Message: "Invalid URL"}}
		}
	}
	return nil
}

func typeIssue(field, expected string, raw json.RawMessage) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + validation.JSONType(raw)}
}
