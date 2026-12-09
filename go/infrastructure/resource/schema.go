package resource

import (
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

// ValidateBaseProps checks the shared UUID and ISO UTC timestamp fields.
// Resource-specific validators can compose it with their additional fields.
func ValidateBaseProps(input database.Record) (BaseProps, []validation.Issue) {
	var props BaseProps
	var issues []validation.Issue
	props.ID, _ = input["id"].(string)
	if !validation.IsRFC9562UUID(props.ID) {
		issues = append(issues, validation.Issue{Field: "id", Code: "invalid_format", Message: "Invalid UUID"})
	}
	for _, field := range []struct {
		name string
		out  *string
	}{{"createdAt", &props.CreatedAt}, {"updatedAt", &props.UpdatedAt}} {
		value, _ := input[field.name].(string)
		_, err := time.Parse(time.RFC3339Nano, value)
		if err != nil || !strings.HasSuffix(value, "Z") || strings.ContainsRune(value, ',') {
			issues = append(issues, validation.Issue{Field: field.name, Code: "invalid_format", Message: "Invalid ISO datetime"})
			continue
		}
		*field.out = value
	}
	if len(issues) != 0 {
		return BaseProps{}, issues
	}
	return props, nil
}
