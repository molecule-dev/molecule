package article

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const invalidStatus = `Invalid option: expected one of "draft"|"published"`
const invalidFilterStatus = `: Invalid option: expected one of "draft"|"published"|"all"`
const oversizedMetadata = "metadata must be at most 16 KB serialized"

// DecodeInput validates the article request and strips fields outside its schema.
func DecodeInput(data json.RawMessage, create bool) (Input, error) {
	var input Input
	var fields map[string]json.RawMessage
	if validation.JSONType(data) != "object" || json.Unmarshal(data, &fields) != nil {
		return input, Invalid(": " + invalidType("object", data))
	}
	var issues []string
	for _, field := range []struct {
		name   string
		target **string
		limit  int
		trim   bool
	}{
		{"title", &input.Title, 300, true},
		{"description", &input.Description, 1000, false},
		{"body", &input.Body, 200000, true},
	} {
		value, issue := readText(fields[field.name], create && field.trim, field.trim, field.limit)
		*field.target = value
		issues = addIssue(issues, field.name, issue)
	}
	input.TagList, issues = readTags(fields["tagList"], issues)
	if raw := fields["status"]; raw != nil {
		var status string
		if json.Unmarshal(raw, &status) != nil || status != Draft && status != Published {
			issues = addIssue(issues, "status", invalidStatus)
		} else {
			input.Status = &status
		}
	}
	if raw := fields["preserveSlug"]; !create && raw != nil && json.Unmarshal(raw, &input.PreserveSlug) != nil {
		issues = addIssue(issues, "preserveSlug", "Invalid input")
	}
	if raw := fields["metadata"]; raw != nil {
		if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &input.Metadata) != nil {
			issues = addIssue(issues, "metadata", invalidType("record", raw))
		} else if _, err := encodeMetadata(input.Metadata); err != nil {
			issues = addIssue(issues, "metadata", oversizedMetadata)
		}
	}
	if len(issues) != 0 {
		return Input{}, Invalid(strings.Join(issues, ", "))
	}
	return input, nil
}

func addIssue(issues []string, field, detail string) []string {
	if detail == "" {
		return issues
	}
	return append(issues, field+": "+detail)
}

func invalidType(expected string, raw json.RawMessage) string {
	return "Invalid input: expected " + expected + ", received " + validation.JSONType(raw)
}

func readText(raw json.RawMessage, required, trim bool, limit int) (*string, string) {
	if raw == nil && !required {
		return nil, ""
	}
	var value string
	if validation.JSONType(raw) != "string" || json.Unmarshal(raw, &value) != nil {
		return nil, invalidType("string", raw)
	}
	value, issue := normalizeText(value, trim, limit)
	return &value, issue
}

func normalizeText(value string, trim bool, limit int) (string, string) {
	if trim {
		value = strings.TrimFunc(value, validation.JavaScriptWhitespace)
		if value == "" {
			return value, "Too small: expected string to have >=1 characters"
		}
	}
	if utf8.RuneCountInString(value) > limit {
		return value, fmt.Sprintf("Too big: expected string to have <=%d characters", limit)
	}
	return value, ""
}

func readTags(raw json.RawMessage, issues []string) (*[]string, []string) {
	if raw == nil {
		return nil, issues
	}
	var values []json.RawMessage
	if validation.JSONType(raw) != "array" || json.Unmarshal(raw, &values) != nil {
		return nil, addIssue(issues, "tagList", invalidType("array", raw))
	}
	if len(values) > 20 {
		return nil, addIssue(issues, "tagList", "Too big: expected array to have <=20 items")
	}
	tags := make([]string, 0, len(values))
	for index, raw := range values {
		value, issue := readText(raw, true, true, 50)
		issues = addIssue(issues, "tagList."+strconv.Itoa(index), issue)
		if value != nil {
			tags = append(tags, *value)
		}
	}
	return &tags, issues
}

func encodeMetadata(metadata map[string]any) ([]byte, error) {
	encoded, err := json.Marshal(metadata)
	if err != nil || !fitsMetadata(encoded) {
		return nil, Invalid("metadata: " + oversizedMetadata)
	}
	return encoded, nil
}

func fitsMetadata(encoded []byte) bool {
	const limit = 16384
	units := 0
	for len(encoded) > 0 && units <= limit {
		if encoded[0] == '\\' && len(encoded) > 1 {
			// Go escapes these five characters that JavaScript JSON leaves literal.
			if len(encoded) >= 6 {
				switch string(encoded[:6]) {
				case `\u0026`, `\u003c`, `\u003e`, `\u2028`, `\u2029`:
					units++
					encoded = encoded[6:]
					continue
				}
			}
			units += 2
			encoded = encoded[2:]
			continue
		}
		value, size := utf8.DecodeRune(encoded)
		units += utf16.RuneLen(value)
		encoded = encoded[size:]
	}
	return units <= limit
}
