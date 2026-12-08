package eventtype

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var datePattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

func typeIssue(field, expected, received string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
}

func stringField(field string, raw json.RawMessage, required, nullable bool, minimum, maximum int) (*string, []validation.Issue) {
	kind := validation.JSONType(raw)
	if kind == "undefined" && !required || kind == "null" && nullable {
		return nil, nil
	}
	if kind != "string" {
		return nil, []validation.Issue{typeIssue(field, "string", kind)}
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, []validation.Issue{typeIssue(field, "string", kind)}
	}
	var issues []validation.Issue
	if minimum > 0 && value == "" {
		issues = append(issues, validation.Issue{Field: field, Code: "too_small", Message: fmt.Sprintf("Too small: expected string to have >=%d characters", minimum)})
	}
	if utf8.RuneCountInString(value) > maximum {
		issues = append(issues, validation.Issue{Field: field, Code: "too_big", Message: fmt.Sprintf("Too big: expected string to have <=%d characters", maximum)})
	}
	return &value, issues
}

func intField(field string, raw json.RawMessage, required, nullable bool, low, high int) (*int, []validation.Issue) {
	kind := validation.JSONType(raw)
	if kind == "undefined" && !required || kind == "null" && nullable {
		return nil, nil
	}
	if kind != "number" {
		return nil, []validation.Issue{typeIssue(field, "number", kind)}
	}
	num, err := strconv.ParseFloat(string(raw), 64)
	if err != nil && !math.IsInf(num, 0) {
		return nil, []validation.Issue{typeIssue(field, "number", kind)}
	}
	value, issues := validation.BoundedInteger(field, num, validation.IntegerBounds{Min: low, Max: high})
	return &value, issues
}

// DecodeInput validates the create or update wire shape and discards undeclared fields.
func DecodeInput(raw json.RawMessage, creating bool) (Input, []validation.Issue) {
	var values map[string]json.RawMessage
	if kind := validation.JSONType(raw); kind != "object" || json.Unmarshal(raw, &values) != nil {
		return Input{}, []validation.Issue{typeIssue("", "object", kind)}
	}
	var input Input
	var issues []validation.Issue
	text := func(key string, field *resourcewire.Optional[*string], required, nullable bool, minimum, maximum int) {
		raw, present := values[key]
		value, failures := stringField(key, raw, required, nullable, minimum, maximum)
		*field = resourcewire.Optional[*string]{Set: present, Value: value}
		issues = append(issues, failures...)
	}
	integer := func(key string, field *resourcewire.Optional[*int], nullable bool, low, high int) {
		raw, present := values[key]
		value, failures := intField(key, raw, false, nullable, low, high)
		*field = resourcewire.Optional[*int]{Set: present, Value: value}
		issues = append(issues, failures...)
	}
	flag := func(key string, field *resourcewire.Optional[*bool]) {
		if raw, ok := values[key]; ok {
			if validation.JSONType(raw) != "boolean" {
				issues = append(issues, typeIssue(key, "boolean", validation.JSONType(raw)))
				return
			}
			value := string(raw) == "true"
			*field = resourcewire.Optional[*bool]{Set: true, Value: &value}
		}
	}
	text("name", &input.Name, creating, false, 1, 120)
	text("slug", &input.Slug, creating, false, 1, 80)
	if input.Slug.Value != nil && !slugPattern.MatchString(*input.Slug.Value) {
		issues = append(issues, validation.Issue{Field: "slug", Code: "invalid_format", Message: "slug must be lowercase kebab-case"})
	}
	text("description", &input.Description, false, true, 0, 2000)
	integer("duration_minutes", &input.DurationMinutes, false, 5, 480)
	if raw, set := values["location_kind"]; set {
		var kind LocationKind
		_ = json.Unmarshal(raw, &kind)
		switch kind {
		case Video, Phone, InPerson, Custom:
			input.LocationKind = resourcewire.Optional[*LocationKind]{Set: true, Value: &kind}
		default:
			issues = append(issues, validation.Issue{Field: "location_kind", Code: "invalid_value", Message: `Invalid option: expected one of "video"|"phone"|"in_person"|"custom"`})
		}
	}
	input.LocationValue = values["location_value"]
	integer("buffer_before_minutes", &input.BufferBeforeMinutes, false, 0, 240)
	integer("buffer_after_minutes", &input.BufferAfterMinutes, false, 0, 240)
	integer("min_notice_minutes", &input.MinNoticeMinutes, false, 0, 10080)
	integer("max_per_day", &input.MaxPerDay, true, 1, 100)
	flag("requires_confirmation", &input.RequiresConfirmation)
	text("color", &input.Color, false, true, 0, 40)
	flag("is_active", &input.IsActive)
	integer("position", &input.Position, false, math.MinInt32, math.MaxInt32)
	return input, issues
}

// DecodeRules validates each element of an availability-rule replacement in wire order.
func DecodeRules(raw json.RawMessage) ([]RuleInput, []validation.Issue) {
	var entries []json.RawMessage
	if kind := validation.JSONType(raw); kind != "array" || json.Unmarshal(raw, &entries) != nil {
		return nil, []validation.Issue{typeIssue("", "array", kind)}
	}
	rules := make([]RuleInput, 0, len(entries))
	var issues []validation.Issue
	for index, entry := range entries {
		path := strconv.Itoa(index)
		var fields map[string]json.RawMessage
		if kind := validation.JSONType(entry); kind != "object" || json.Unmarshal(entry, &fields) != nil {
			issues = append(issues, typeIssue(path, "object", kind))
			continue
		}
		day, dayIssues := intField(path+".day_of_week", fields["day_of_week"], true, false, 0, 6)
		start, startIssues := intField(path+".start_minute", fields["start_minute"], true, false, 0, 1439)
		end, endIssues := intField(path+".end_minute", fields["end_minute"], true, false, 0, 1440)
		zone, zoneIssues := stringField(path+".timezone", fields["timezone"], true, false, 1, 80)
		for _, found := range [][]validation.Issue{dayIssues, startIssues, endIssues, zoneIssues} {
			issues = append(issues, found...)
		}
		if day != nil && start != nil && end != nil && zone != nil {
			rules = append(rules, RuleInput{DayOfWeek: *day, StartMinute: *start, EndMinute: *end, Timezone: *zone})
		}
	}
	return rules, issues
}

func AvailabilityDate(values []string) (string, []validation.Issue) {
	switch {
	case len(values) == 0:
		return "", []validation.Issue{typeIssue("date", "string", "undefined")}
	case len(values) > 1:
		return "", []validation.Issue{typeIssue("date", "string", "array")}
	case !datePattern.MatchString(values[0]):
		return "", []validation.Issue{{Field: "date", Code: "invalid_format", Message: "date must be YYYY-MM-DD"}}
	default:
		return values[0], nil
	}
}
