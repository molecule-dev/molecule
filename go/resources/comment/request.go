package comment

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeWrite applies the published resource's create or update body schema.
func DecodeWrite(raw json.RawMessage, create bool) (Create, []validation.Issue) {
	var fields map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return Create{}, []validation.Issue{{Code: "invalid_type", Message: "Invalid input: expected object, received " + validation.JSONType(raw)}}
	}
	var result Create
	body, issues := decodeText(fields["body"], "body", 10_000)
	if body != nil {
		result.Body = *body
	}
	if !create {
		return result, issues
	}
	if raw, supplied := fields["parentId"]; supplied {
		id, failures := validation.StringField(raw, "parentId", 0, -1)
		issues = append(issues, failures...)
		if id != nil && !validation.IsRFC9562UUID(*id) {
			issues = append(issues, validation.Issue{Field: "parentId", Code: "invalid_format", Message: "Invalid UUID"})
		}
		result.ParentID = id
	}
	if raw, supplied := fields["authorName"]; supplied {
		name, failures := decodeText(raw, "authorName", 120)
		issues = append(issues, failures...)
		result.AuthorName = name
	}
	return result, issues
}

func decodeText(raw json.RawMessage, field string, maximum int) (*string, []validation.Issue) {
	value, issues := validation.StringField(raw, field, 0, -1)
	if len(issues) != 0 {
		return nil, issues
	}
	text := strings.TrimFunc(*value, validation.JavaScriptWhitespace)
	length := len(utf16.Encode([]rune(text)))
	switch {
	case length == 0:
		return nil, []validation.Issue{{Field: field, Code: "too_small", Message: "Too small: expected string to have >=1 characters"}}
	case length > maximum:
		return nil, []validation.Issue{{Field: field, Code: "too_big", Message: fmt.Sprintf("Too big: expected string to have <=%d characters", maximum)}}
	}
	return &text, nil
}
