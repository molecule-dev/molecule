package bookmark

import (
	"encoding/json"
	"unicode/utf8"
)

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
		var value *string
		if err := json.Unmarshal(data, &value); err != nil || value == nil {
			issues = append(issues, name+": Invalid input: expected string, received "+inputType(data))
			if len(data) > 0 && data[0] == '[' {
				var items []json.RawMessage
				if json.Unmarshal(data, &items) == nil {
					switch {
					case len(items) == 0:
						issues = append(issues, name+": Too small: expected array to have >=1 items")
					case len(items) > 255:
						issues = append(issues, name+": Too big: expected array to have <=255 items")
					}
				}
			}
			continue
		}
		switch count := utf8.RuneCountInString(*value); {
		case count == 0:
			issues = append(issues, name+": Too small: expected string to have >=1 characters")
		case count > 255:
			issues = append(issues, name+": Too big: expected string to have <=255 characters")
		default:
			values[index] = value
		}
	}
	if len(issues) != 0 {
		return Input{}, issues
	}
	return Input{ResourceType: *values[0], ResourceID: *values[1], Folder: values[2]}, nil
}

func inputType(data json.RawMessage) string {
	if len(data) == 0 {
		return "undefined"
	}
	switch data[0] {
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
