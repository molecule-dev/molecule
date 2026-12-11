package journal

import (
	"encoding/json"
	"strconv"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeInput validates the create and update JSON schemas before forming a
// service input. Unknown fields are ignored.
func DecodeInput(raw json.RawMessage, create bool) (Input, []validation.Issue) {
	var fields map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return Input{}, []validation.Issue{journalTypeIssue("", "object", raw)}
	}
	var input Input
	var issues []validation.Issue
	if value := fields["mood"]; value != nil {
		var mood Mood
		if json.Unmarshal(value, &mood) != nil || mood.Score() == 0 {
			issues = append(issues, validation.Issue{Field: "mood", Code: "invalid_value", Message: `Invalid option: expected one of "radiant"|"good"|"neutral"|"low"|"struggling"`})
		} else {
			input.Mood = resourcewire.Optional[*Mood]{Set: true, Value: &mood}
		}
	}
	for _, field := range []struct {
		name     string
		target   *resourcewire.Optional[*string]
		max      int
		required bool
		nonempty bool
	}{{"title", &input.Title, 240, false, false}, {"body", &input.Body, 50_000, create, true}} {
		value := fields[field.name]
		if value != nil || field.required {
			text, failures := journalString(value, field.name, field.max, field.nonempty)
			issues = append(issues, failures...)
			*field.target = resourcewire.Optional[*string]{Set: true, Value: text}
		}
	}
	if value := fields["tags"]; value != nil {
		var list []json.RawMessage
		switch {
		case validation.JSONType(value) != "array" || json.Unmarshal(value, &list) != nil:
			issues = append(issues, journalTypeIssue("tags", "array", value))
		case len(list) > 50:
			issues = append(issues, validation.Issue{Field: "tags", Code: "too_big", Message: "Too big: expected array to have <=50 items"})
		default:
			input.Tags = resourcewire.Optional[[]string]{Set: true, Value: make([]string, 0, len(list))}
			for i, raw := range list {
				tag, failures := journalString(raw, "tags."+strconv.Itoa(i), 64, true)
				issues = append(issues, failures...)
				if tag != nil {
					input.Tags.Value = append(input.Tags.Value, *tag)
				}
			}
		}
	}
	if value := fields["prompt_id"]; value != nil {
		prompt, failures := journalString(value, "prompt_id", len(value), false)
		issues = append(issues, failures...)
		if prompt != nil && !validation.IsRFC9562UUID(*prompt) {
			issues = append(issues, validation.Issue{Field: "prompt_id", Code: "invalid_format", Message: "Invalid UUID"})
		}
		input.Prompt = resourcewire.Optional[*string]{Set: true, Value: prompt}
	}
	if value := fields["written_at"]; value != nil {
		date, failures := journalString(value, "written_at", len(value), false)
		issues = append(issues, failures...)
		input.WrittenAt = resourcewire.Optional[*string]{Set: true, Value: date}
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	return input, nil
}

func journalString(raw json.RawMessage, field string, max int, nonempty bool) (*string, []validation.Issue) {
	if validation.JSONType(raw) != "string" {
		return nil, []validation.Issue{journalTypeIssue(field, "string", raw)}
	}
	text, issues := validation.OptionalString(raw, field, max)
	if text != nil && nonempty && *text == "" {
		return nil, []validation.Issue{{Field: field, Code: "too_small", Message: "Too small: expected string to have >=1 characters"}}
	}
	return text, issues
}

func journalTypeIssue(field, expected string, raw json.RawMessage) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + validation.JSONType(raw)}
}
