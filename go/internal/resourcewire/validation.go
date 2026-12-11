package resourcewire

import (
	"bytes"
	"encoding/json"
	"fmt"
	"unicode/utf8"
)

// JSONType reports the type of a parsed JSON field for a public validation issue.
func JSONType(data json.RawMessage) string {
	data = bytes.TrimSpace(data)
	if len(data) == 0 {
		return "undefined"
	}
	switch data[0] {
	case '"':
		return "string"
	case '[':
		return "array"
	case '{':
		return "object"
	case 'n':
		return "null"
	case 't', 'f':
		return "boolean"
	default:
		return "number"
	}
}

// ReadStringField reads a required JSON string with the public schema's size
// rules. A string remains available for further checks when its size is invalid.
func ReadStringField(name string, data json.RawMessage, lower, upper int) (*string, []string) {
	size, typ, unit := 0, "string", "characters"
	var value *string
	var issues []string
	if err := json.Unmarshal(data, &value); err == nil && value != nil {
		size = utf8.RuneCountInString(*value)
	} else {
		actual := JSONType(data)
		issues = append(issues, name+": Invalid input: expected string, received "+actual)
		if actual != "array" {
			return nil, issues
		}
		var items []json.RawMessage
		if json.Unmarshal(data, &items) != nil {
			return nil, issues
		}
		size, typ, unit = len(items), "array", "items"
	}
	if issue := sizeIssue(name, typ, unit, size, lower, upper); issue != "" {
		issues = append(issues, issue)
	}
	return value, issues
}

func sizeIssue(name, typ, unit string, size, lower, upper int) string {
	var kind, limit string
	switch {
	case size < lower:
		kind, limit = "small", fmt.Sprintf(">=%d", lower)
	case size > upper:
		kind, limit = "big", fmt.Sprintf("<=%d", upper)
	default:
		return ""
	}
	if lower == upper {
		limit = fmt.Sprintf("exactly %d", lower)
	}
	return fmt.Sprintf("%s: Too %s: expected %s to have %s %s", name, kind, typ, limit, unit)
}
