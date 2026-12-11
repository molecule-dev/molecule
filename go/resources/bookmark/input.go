package bookmark

import (
	"encoding/json"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

// Input holds the resource reference and optional folder from the creation schema.
type Input struct {
	ResourceType string
	ResourceID   string
	Folder       *string
}

// Parse validates the bookmark creation schema and drops unrecognized fields.
func Parse(body map[string]json.RawMessage) (Input, []string) {
	var values [3]*string
	var issues []string
	for index, name := range []string{"resourceType", "resourceId", "folder"} {
		data := body[name]
		if len(data) == 0 && name == "folder" {
			continue
		}
		value, fieldIssues := resourcewire.ReadStringField(name, data, 1, 255)
		values[index] = value
		issues = append(issues, fieldIssues...)
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	return Input{ResourceType: *values[0], ResourceID: *values[1], Folder: values[2]}, nil
}
