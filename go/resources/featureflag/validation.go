package featureflag

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var keyPattern = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)
var uuidPattern = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)
var states = []string{"on", "off", "killed", "scheduled"}

// CreateInput, UpdateInput and RuleInput contain their respective parsed fields.
type (
	CreateInput struct{ fields database.Record }
	UpdateInput struct{ fields database.Record }
	RuleInput   struct{ fields database.Record }
)

// ListOptions specifies the owner's flag filters and paging.
type ListOptions struct {
	Page, Limit                   int
	ProjectID, Environment, State string
}

type schemaField struct {
	name, kind string
	min, max   int
	required   bool
	choices    []string
	pattern    *regexp.Regexp
}

var fields = []schemaField{
	{name: "name", kind: "string", min: 1, max: 255, required: true},
	{name: "description", kind: "string", max: 2000},
	{name: "default_value", kind: "json"},
	{name: "rollout_percentage", kind: "number", max: 100},
	{name: "is_enabled", kind: "boolean"},
	{name: "environment", kind: "string", min: 1, max: 64},
	{name: "stale_days", kind: "number"},
}

var createFields = slices.Concat([]schemaField{
	{name: "project_id", kind: "string", pattern: uuidPattern},
	{name: "key", kind: "string", min: 1, max: 120, pattern: keyPattern, required: true},
}, slices.Insert(slices.Clone(fields), 2, schemaField{name: "flag_type", kind: "string", choices: []string{"boolean", "multivariate", "string", "number"}}))

var updateFields = slices.Insert(slices.Clone(fields), 5, schemaField{name: "state", kind: "string", choices: states})

var ruleFields = []schemaField{
	{name: "attribute", kind: "string", min: 1, max: 120, required: true},
	{name: "operator", kind: "string", min: 1, max: 40, required: true},
	{name: "value", kind: "json"},
	{name: "serve_value", kind: "json"},
	{name: "priority", kind: "number", max: 10_000},
	{name: "description", kind: "string", max: 2000},
}

func ParseCreate(body map[string]json.RawMessage) (CreateInput, []validation.Issue) {
	input, issues := parseFields(body, createFields, true)
	return CreateInput{input}, issues
}

func ParseUpdate(body map[string]json.RawMessage) (UpdateInput, []validation.Issue) {
	input, issues := parseFields(body, updateFields, false)
	return UpdateInput{input}, issues
}

func ParseRule(body map[string]json.RawMessage) (RuleInput, []validation.Issue) {
	input, issues := parseFields(body, ruleFields, true)
	return RuleInput{input}, issues
}

func ParseList(query url.Values) (ListOptions, []validation.Issue) {
	result := ListOptions{Page: 1, Limit: 50}
	var issues []validation.Issue
	for _, field := range []struct {
		name string
		dest *int
		max  int
	}{{"page", &result.Page, 0}, {"limit", &result.Limit, 200}} {
		if !query.Has(field.name) {
			continue
		}
		number := math.NaN()
		if len(query[field.name]) == 1 {
			number = validation.QueryNumber(query.Get(field.name))
		}
		value, problems := (schemaField{name: field.name, kind: "number", min: 1, max: field.max}).number(number)
		if len(problems) != 0 {
			issues = append(issues, problems...)
		} else {
			*field.dest = value
		}
	}
	raw := make(map[string]json.RawMessage)
	for _, field := range []string{"project_id", "environment", "state"} {
		if query.Has(field) {
			var input any = query[field]
			if len(query[field]) == 1 {
				input = query.Get(field)
			}
			raw[field], _ = json.Marshal(input)
		}
	}
	parsed, filterIssues := parseFields(raw, []schemaField{
		{name: "project_id", kind: "string", pattern: uuidPattern},
		{name: "environment", kind: "string", min: 1, max: 64},
		{name: "state", kind: "string", choices: states},
	}, false)
	issues = append(issues, filterIssues...)
	result.ProjectID, _ = parsed["project_id"].(string)
	result.Environment, _ = parsed["environment"].(string)
	result.State, _ = parsed["state"].(string)
	return result, issues
}

func parseFields(input map[string]json.RawMessage, schema []schemaField, create bool) (database.Record, []validation.Issue) {
	result := make(database.Record, len(schema))
	var issues []validation.Issue
	for _, field := range schema {
		raw, present := input[field.name]
		if !present && !(field.required && create) {
			continue
		}
		value, problems := field.parse(raw)
		if len(problems) != 0 {
			issues = append(issues, problems...)
			continue
		}
		result[field.name] = value
	}
	return result, issues
}

func (field schemaField) parse(raw json.RawMessage) (any, []validation.Issue) {
	if field.kind == "json" {
		return string(raw), nil
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	_ = decoder.Decode(&value)
	if field.choices != nil {
		if text, ok := value.(string); ok && slices.Contains(field.choices, text) {
			return value, nil
		}
		message := `Invalid option: expected one of "` + strings.Join(field.choices, `"|"`) + `"`
		return nil, []validation.Issue{issue(field.name, "invalid_value", message)}
	}
	kind := receivedType(value, len(raw) == 0)
	if kind != field.kind {
		problems := []validation.Issue{issue(field.name, "invalid_type", fmt.Sprintf("Invalid input: expected %s, received %s", field.kind, kind))}
		if items, ok := value.([]any); ok && field.kind == "string" {
			problems = append(problems, field.length(len(items), "array", "items")...)
		}
		return nil, problems
	}
	switch typed := value.(type) {
	case string:
		problems := field.length(len(utf16.Encode([]rune(typed))), "string", "characters")
		if field.pattern != nil && !field.pattern.MatchString(typed) {
			message := "Invalid UUID"
			if field.pattern != uuidPattern {
				message = "Invalid string: must match pattern /" + field.pattern.String() + "/"
			}
			problems = append(problems, issue(field.name, "invalid_format", message))
		}
		return typed, problems
	case json.Number:
		number, _ := typed.Float64()
		return field.number(number)
	}
	return value, nil
}

func issue(name, code, message string) validation.Issue {
	return validation.Issue{Field: name, Code: code, Message: message}
}

func (field schemaField) length(size int, kind, units string) []validation.Issue {
	if size < field.min {
		return []validation.Issue{issue(field.name, "too_small", fmt.Sprintf("Too small: expected %s to have >=%d %s", kind, field.min, units))}
	}
	if field.max > 0 && size > field.max {
		return []validation.Issue{issue(field.name, "too_big", fmt.Sprintf("Too big: expected %s to have <=%d %s", kind, field.max, units))}
	}
	return nil
}

func (field schemaField) number(number float64) (int, []validation.Issue) {
	return validation.BoundedInteger(field.name, number, validation.IntegerBounds{Min: field.min, Max: field.max})
}

func receivedType(value any, absent bool) string {
	if absent {
		return "undefined"
	}
	switch value.(type) {
	case nil:
		return "null"
	case string:
		return "string"
	case json.Number:
		return "number"
	case bool:
		return "boolean"
	case []any:
		return "array"
	default:
		return "object"
	}
}
