package task

import (
	"encoding/json"
	"math"
	"net/url"
	"regexp"
	"strconv"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var taskUUID = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)

func invalidType(field, expected, actual string) validation.Issue {
	return issue(field, "Invalid input: expected "+expected+", received "+actual, "invalid_type")
}

func decodeObject(raw json.RawMessage) map[string]json.RawMessage {
	var fields map[string]json.RawMessage
	if validation.JSONType(raw) == "object" {
		_ = json.Unmarshal(raw, &fields)
	}
	return fields
}

type inputField struct {
	name, kind string
	value      any
}

// DecodeInput normalizes the public JSON shape and emits fields in schema order.
func DecodeInput(raw json.RawMessage, creating bool) (Input, []validation.Issue) {
	values := decodeObject(raw)
	if values == nil {
		return Input{}, []validation.Issue{invalidType("", "object", validation.JSONType(raw))}
	}
	var input Input
	fields := []inputField{
		{"title", "string", &input.Title}, {"description", "string", &input.Description},
		{"parent_id", "string", &input.ParentID}, {"priority", "number", &input.Priority},
		{"due_date", "string", &input.DueDate}, {"due_time", "string", &input.DueTime},
		{"recurrence_rule", "string", &input.RecurrenceRule}, {"position", "number", &input.Position},
	}
	if !creating {
		fields = append(fields, inputField{"is_completed", "boolean", &input.Completed})
	}
	typeFailures := make(map[string]validation.Issue)
	for _, field := range fields {
		raw, present := values[field.name]
		if !present {
			continue
		}
		kind := validation.JSONType(raw)
		if kind != field.kind && kind != "null" {
			typeFailures[field.name] = invalidType(field.name, field.kind, kind)
			continue
		}
		if err := json.Unmarshal(raw, field.value); err != nil {
			typeFailures[field.name] = invalidType(field.name, field.kind, numberType(raw))
		}
	}
	_, failures := input.values(creating)
	if len(typeFailures) == 0 && failures == nil {
		return input, nil
	}
	var issues []validation.Issue
	for _, field := range fields {
		if typeFailure, ok := typeFailures[field.name]; ok {
			issues = append(issues, typeFailure)
			continue
		}
		if failures != nil {
			for _, failure := range failures.Issues {
				if failure.Field == field.name {
					issues = append(issues, failure)
				}
			}
		}
	}
	return Input{}, issues
}

func numberType(raw json.RawMessage) string {
	value, _ := strconv.ParseFloat(string(raw), 64)
	if math.IsInf(value, 1) {
		return "Infinity"
	}
	if math.IsInf(value, -1) {
		return "-Infinity"
	}
	return validation.JSONType(raw)
}

// DecodePositions validates the bulk reorder request before any database mutation.
func DecodePositions(raw json.RawMessage) ([]Position, []validation.Issue) {
	fields := decodeObject(raw)
	if fields == nil {
		return nil, []validation.Issue{invalidType("", "object", validation.JSONType(raw))}
	}
	var entries []json.RawMessage
	items := fields["tasks"]
	if kind := validation.JSONType(items); kind != "array" || json.Unmarshal(items, &entries) != nil {
		return nil, []validation.Issue{invalidType("tasks", "array", kind)}
	}
	if len(entries) == 0 {
		return nil, []validation.Issue{issue("tasks", "Too small: expected array to have >=1 items", "too_small")}
	}
	positions := make([]Position, len(entries))
	var issues []validation.Issue
	for index, entry := range entries {
		path := "tasks." + strconv.Itoa(index)
		row := decodeObject(entry)
		if row == nil {
			issues = append(issues, invalidType(path, "object", validation.JSONType(entry)))
			continue
		}
		position := &positions[index]
		if id := row["id"]; validation.JSONType(id) != "string" || json.Unmarshal(id, &position.ID) != nil {
			issues = append(issues, invalidType(path+".id", "string", validation.JSONType(id)))
		} else if !taskUUID.MatchString(position.ID) {
			issues = append(issues, issue(path+".id", "Invalid UUID", "invalid_format"))
		}
		if number := row["position"]; validation.JSONType(number) != "number" || json.Unmarshal(number, &position.Position) != nil {
			issues = append(issues, invalidType(path+".position", "number", numberType(number)))
		}
	}
	return positions, issues
}

// DecodeQuery applies JavaScript query coercion and rejects ambiguous filters.
func DecodeQuery(values url.Values) (Query, []validation.Issue) {
	var query Query
	var issues []validation.Issue
	if parents := values["parent_id"]; len(parents) > 0 {
		switch {
		case len(parents) != 1:
			issues = append(issues, invalidType("parent_id", "string", "array"))
		case !taskUUID.MatchString(parents[0]):
			issues = append(issues, issue("parent_id", "Invalid UUID", "invalid_format"))
		default:
			value := parents[0]
			query.ParentID = Optional[*string]{Value: &value, Set: true}
		}
	}
	if completed := values["completed"]; len(completed) > 0 {
		truthy := len(completed) > 1 || completed[0] != ""
		query.Completed = &truthy
	}
	if dates := values["due_date"]; len(dates) > 0 {
		if len(dates) != 1 {
			issues = append(issues, invalidType("due_date", "string", "array"))
		} else if dates[0] != "" && !isDate(dates[0]) {
			issues = append(issues, issue("due_date", "Invalid calendar date", "invalid_format"))
		} else {
			query.DueDate = dates[0]
		}
	}
	if filters := values["filter"]; len(filters) > 0 {
		if len(filters) == 1 && (filters[0] == "today" || filters[0] == "upcoming") {
			query.Filter = filters[0]
		} else {
			issues = append(issues, issue("filter", `Invalid option: expected one of "today"|"upcoming"`, "invalid_value"))
		}
	}
	for _, field := range []struct {
		name   string
		bounds validation.IntegerBounds
	}{{"limit", validation.IntegerBounds{Min: 1, Max: 500}}, {"offset", validation.IntegerBounds{Min: 0}}} {
		raw := values[field.name]
		if len(raw) == 0 {
			continue
		}
		number := math.NaN()
		if len(raw) == 1 {
			number = validation.QueryNumber(raw[0])
		}
		value, failures := validation.BoundedInteger(field.name, number, field.bounds)
		issues = append(issues, failures...)
		if field.name == "limit" {
			query.Limit = &value
		} else {
			query.Offset = value
		}
	}
	return query, issues
}
