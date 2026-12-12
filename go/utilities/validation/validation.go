// Package validation contains portable resource validation contracts.
package validation

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Issue is a public validation diagnostic with a field path and stable code.
type Issue struct {
	Field   string `json:"field"`
	Message string `json:"message"`
	Code    string `json:"code"`
}

// Schema validates an input and returns a typed result when successful.
type Schema[T any] func(any) (T, []Issue)

// JSONType reports the wire type of a raw JSON value. An absent value is undefined.
func JSONType(value json.RawMessage) string {
	value = bytes.TrimSpace(value)
	if len(value) == 0 {
		return "undefined"
	}
	switch value[0] {
	case '"':
		return "string"
	case 'n':
		return "null"
	case 't', 'f':
		return "boolean"
	case '[':
		return "array"
	case '{':
		return "object"
	default:
		return "number"
	}
}

// StringField applies a required string schema with separate minimum and maximum
// lengths. It measures Unicode code points and also reports size errors on an
// array supplied where a string is required. A negative maximum has no limit.
func StringField(value json.RawMessage, field string, minimum, maximum int) (*string, []Issue) {
	kind := JSONType(value)
	issue := Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected string, received " + kind}
	var issues []Issue
	var result *string
	var size int
	unit := "characters"
	switch kind {
	case "string":
		var text string
		if json.Unmarshal(value, &text) != nil {
			return nil, []Issue{issue}
		}
		result, size = &text, utf8.RuneCountInString(text)
	case "array":
		issues = append(issues, issue)
		var items []json.RawMessage
		if json.Unmarshal(value, &items) != nil {
			return nil, issues
		}
		size, unit = len(items), "items"
	default:
		return nil, []Issue{issue}
	}
	if size < minimum {
		issues = append(issues, Issue{Field: field, Code: "too_small", Message: fmt.Sprintf("Too small: expected %s to have >=%d %s", kind, minimum, unit)})
	}
	if maximum >= 0 && size > maximum {
		issues = append(issues, Issue{Field: field, Code: "too_big", Message: fmt.Sprintf("Too big: expected %s to have <=%d %s", kind, maximum, unit)})
	}
	return result, issues
}

// OptionalString accepts an omitted or null string and measures length in UTF-16 units.
func OptionalString(value json.RawMessage, field string, maxUnits int) (*string, []Issue) {
	if len(value) == 0 {
		return nil, nil
	}
	var result *string
	if json.Unmarshal(value, &result) != nil {
		return nil, []Issue{{Field: field, Code: "invalid_type", Message: "Invalid input: expected string, received " + JSONType(value)}}
	}
	if result != nil && len(utf16.Encode([]rune(*result))) > maxUnits {
		return nil, []Issue{{Field: field, Code: "too_big", Message: fmt.Sprintf("Too big: expected string to have <=%d characters", maxUnits)}}
	}
	return result, nil
}

// SafeParse validates input and returns the detailed failure when invalid.
func SafeParse[T any](schema Schema[T], input any) (T, []Issue) { return schema(input) }

// IssuesError carries structured diagnostics from a failed validation.
type IssuesError struct {
	Issues []Issue
}

func (e *IssuesError) Error() string {
	messages := make([]string, len(e.Issues))
	for i, issue := range e.Issues {
		if issue.Field == "" {
			messages[i] = issue.Message
		} else {
			messages[i] = issue.Field + ": " + issue.Message
		}
	}
	return strings.Join(messages, ", ")
}

// Validate returns typed data or an error carrying every field diagnostic.
func Validate[T any](schema Schema[T], input any) (T, error) {
	result, issues := SafeParse(schema, input)
	if len(issues) != 0 {
		var zero T
		return zero, &IssuesError{Issues: issues}
	}
	return result, nil
}

// Resource validates a resource input and prefixes field errors with its name.
func Resource[T any](name string, schema Schema[T], input any) (T, error) {
	result, issues := schema(input)
	if len(issues) == 0 {
		return result, nil
	}
	messages := make([]string, len(issues))
	for i, issue := range issues {
		messages[i] = name + "." + issue.Field + ": " + issue.Message
	}
	var zero T
	return zero, fmt.Errorf("%s", strings.Join(messages, ", "))
}

var uuid = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)
var strictUUID = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)

const wireWhitespace = `\x09-\x0d \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

var email = regexp.MustCompile(`^[^` + wireWhitespace + `@]+@[^` + wireWhitespace + `@]+\.[^` + wireWhitespace + `@]+$`)

const unquotedLocal = `[^<>()\[\]\\.,;:` + wireWhitespace + `@"]+`

var strictEmail = regexp.MustCompile(`^(?:(?:` + unquotedLocal + `)(?:\.` + unquotedLocal + `)*|"[^\r\n\x{2028}\x{2029}]+")@(?:(?:\[|)[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:\]|)|(?:(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}))$`)

// IsUUID checks the UUID representation accepted by the resource utilities.
func IsUUID(value string) bool { return uuid.MatchString(value) }

// IsRFC9562UUID accepts supported UUID versions and the nil and maximum values.
func IsRFC9562UUID(value string) bool { return strictUUID.MatchString(value) }

// IsEmail checks the standard or strict email syntax.
func IsEmail(value string, strict bool) bool {
	if strict {
		return strictEmail.MatchString(value)
	}
	return email.MatchString(value)
}
