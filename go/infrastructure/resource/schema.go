package resource

import (
	"encoding/json"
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
