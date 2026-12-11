package resource

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// BaseProps is the shared identity and timestamp schema for resource rows.
type BaseProps struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

var utcTimestamp = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`)

func validBaseID(value string) bool {
	const maximumID = "ffffffff-ffff-ffff-ffff-ffffffffffff"
	// The published schema recognizes the maximum UUID only in lowercase.
	return validation.IsRFC9562UUID(value) && (value == maximumID || !strings.EqualFold(value, maximumID))
}

func validUTCStamp(value string) bool {
	if !utcTimestamp.MatchString(value) {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

// ValidateBaseProps checks the shared UUID and ISO UTC timestamp fields.
// Resource-specific validators can compose it with their additional fields.
func ValidateBaseProps(input database.Record) (BaseProps, []validation.Issue) {
	var props BaseProps
	var issues []validation.Issue
	for _, field := range []struct {
		name        string
		out         *string
		valid       func(string) bool
		formatError string
	}{
		{"id", &props.ID, validBaseID, "Invalid UUID"},
		{"createdAt", &props.CreatedAt, validUTCStamp, "Invalid ISO datetime"},
		{"updatedAt", &props.UpdatedAt, validUTCStamp, "Invalid ISO datetime"},
	} {
		value, present := input[field.name]
		text, isString := value.(string)
		if !isString {
			kind := "undefined"
			if present {
				encoded, err := json.Marshal(value)
				kind = validation.JSONType(encoded)
				if err != nil || kind == "string" {
					kind = "object"
				}
			}
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_type", Message: "Invalid input: expected string, received " + kind})
			continue
		}
		if !field.valid(text) {
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_format", Message: field.formatError})
			continue
		}
		*field.out = text
	}
	if len(issues) != 0 {
		return BaseProps{}, issues
	}
	return props, nil
}

// Validate validates input against a schema, returning an error prefixed with
// "Validation failed: " matching the published schema.validate helper.
func Validate[T any](schema validation.Schema[T], data any) (T, error) {
	result, issues := validation.SafeParse(schema, data)
	if len(issues) != 0 {
		var zero T
		parts := make([]string, len(issues))
		for i, issue := range issues {
			parts[i] = issue.Field + ": " + issue.Message
		}
		return zero, fmt.Errorf("Validation failed: %s", strings.Join(parts, ", "))
	}
	return result, nil
}

// SafeParse validates data against a schema without returning an error value.
func SafeParse[T any](schema validation.Schema[T], data any) (T, []validation.Issue) {
	return validation.SafeParse(schema, data)
}

// ValidateBasePropsPartial validates only the base fields (`id`, `createdAt`,
// `updatedAt`) present in input, matching partial(basePropsSchema).
func ValidateBasePropsPartial(input database.Record) (database.Record, []validation.Issue) {
	out := make(database.Record, 3)
	var issues []validation.Issue
	for _, field := range []struct {
		name        string
		valid       func(string) bool
		formatError string
	}{
		{"id", validBaseID, "Invalid UUID"},
		{"createdAt", validUTCStamp, "Invalid ISO datetime"},
		{"updatedAt", validUTCStamp, "Invalid ISO datetime"},
	} {
		value, present := input[field.name]
		if !present {
			continue
		}
		text, isString := value.(string)
		if !isString {
			encoded, err := json.Marshal(value)
			kind := validation.JSONType(encoded)
			if err != nil || kind == "string" {
				kind = "object"
			}
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_type", Message: "Invalid input: expected string, received " + kind})
			continue
		}
		if !field.valid(text) {
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_format", Message: field.formatError})
			continue
		}
		out[field.name] = text
	}
	if len(issues) != 0 {
		return nil, issues
	}
	return out, nil
}

// PickRecord returns a new record containing only the listed keys that exist
// in input, matching schema.pick for create/update payload projection.
func PickRecord(record database.Record, keys ...string) database.Record {
	picked := make(database.Record, len(keys))
	for _, key := range keys {
		if value, ok := record[key]; ok {
			picked[key] = value
		}
	}
	return picked
}
