// Package validation contains portable resource validation contracts.
package validation

import (
	"fmt"
	"regexp"
	"strings"
)

// Issue is a public validation diagnostic with a field path and stable code.
type Issue struct {
	Field   string `json:"field"`
	Message string `json:"message"`
	Code    string `json:"code"`
}

// Schema validates an input and returns a typed result when successful.
type Schema[T any] func(any) (T, []Issue)

// SafeParse validates input and returns the detailed failure when invalid.
func SafeParse[T any](schema Schema[T], input any) (T, []Issue) { return schema(input) }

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

var uuid = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var email = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
var strictEmail = regexp.MustCompile(`^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|(".+"))@(((\[|)[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(\]|))|(([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}))$`)

// IsUUID checks the UUID representation accepted by the resource utilities.
func IsUUID(value string) bool { return uuid.MatchString(value) }

// IsEmail checks the standard or strict email syntax.
func IsEmail(value string, strict bool) bool {
	if strict {
		return strictEmail.MatchString(value)
	}
	return email.MatchString(value)
}
