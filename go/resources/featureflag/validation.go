package featureflag

import (
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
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
	{name: "stale_days", kind: "number", max: math.MaxInt16},
}

var createFields = slices.Concat([]schemaField{
	{name: "project_id", kind: "string", pattern: uuidPattern},
	{name: "key", kind: "string", min: 1, max: 120, pattern: keyPattern, required: true},
	{name: "flag_type", kind: "string", choices: []string{"boolean", "multivariate", "string", "number"}},
}, fields)

var updateFields = slices.Concat(fields, []schemaField{{name: "state", kind: "string", choices: states}})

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
	raw := make(map[string]json.RawMessage)
	for _, field := range []string{"project_id", "environment", "state"} {
		if query.Has(field) {
			raw[field], _ = json.Marshal(query.Get(field))
		}
	}
	parsed, issues := parseFields(raw, []schemaField{
		{name: "project_id", kind: "string", pattern: uuidPattern},
		{name: "environment", kind: "string", min: 1, max: 64},
		{name: "state", kind: "string", choices: states},
	}, false)
	result := ListOptions{Page: 1, Limit: 50}
	for _, field := range []struct {
		name string
		dest *int
		max  int
	}{{"page", &result.Page, math.MaxInt / 200}, {"limit", &result.Limit, 200}} {
		if !query.Has(field.name) {
			continue
		}
		number, err := strconv.ParseFloat(strings.TrimSpace(query.Get(field.name)), 64)
		if err != nil || math.Trunc(number) != number {
			issues = append(issues, issue(field.name, "invalid_type", "Expected an integer"))
		} else if number < 1 || number > float64(field.max) {
			issues = append(issues, sizeIssue(field.name, number < 1))
		} else {
			*field.dest = int(number)
		}
	}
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
		value, problem := field.parse(raw)
		if problem.Code != "" {
			issues = append(issues, problem)
			continue
		}
		result[field.name] = value
	}
	return result, issues
}

func (field schemaField) parse(raw json.RawMessage) (any, validation.Issue) {
	if field.kind == "json" {
		return string(raw), validation.Issue{}
	}
	var value any
	_ = json.Unmarshal(raw, &value)
	switch value := value.(type) {
	case string:
		if field.kind == "string" {
			size := len(utf16.Encode([]rune(value)))
			switch {
			case size < field.min:
				return nil, sizeIssue(field.name, true)
			case field.max > 0 && size > field.max:
				return nil, sizeIssue(field.name, false)
			case field.choices != nil && !slices.Contains(field.choices, value):
				return nil, issue(field.name, "invalid_value", "Invalid option")
			case field.pattern != nil && !field.pattern.MatchString(value):
				return nil, issue(field.name, "invalid_format", "Invalid string format")
			default:
				return value, validation.Issue{}
			}
		}
	case float64:
		if field.kind == "number" && math.Trunc(value) == value {
			if value < 0 || value > float64(field.max) {
				return nil, sizeIssue(field.name, value < 0)
			}
			return int(value), validation.Issue{}
		}
	case bool:
		if field.kind == "boolean" {
			return value, validation.Issue{}
		}
	}
	return nil, issue(field.name, "invalid_type", fmt.Sprintf("Expected %s", field.kind))
}

func issue(name, code, message string) validation.Issue {
	return validation.Issue{Field: name, Code: code, Message: message}
}

func sizeIssue(name string, small bool) validation.Issue {
	if small {
		return issue(name, "too_small", "Value is below the allowed minimum")
	}
	return issue(name, "too_big", "Value exceeds the allowed maximum")
}
