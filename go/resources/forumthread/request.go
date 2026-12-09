package forumthread

import (
	"encoding/json"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var statuses = []string{string(Open), string(Closed), string(Locked), string(Archived)}
var sorts = []string{"recent", "top", "pinned"}

type requestFields map[string]json.RawMessage

// DecodeCreate reads the public create-thread schema.
func DecodeCreate(raw json.RawMessage) (NewThread, []validation.Issue) {
	fields, issues := objectFields(raw)
	if len(issues) != 0 {
		return NewThread{}, issues
	}
	title, titleIssues := textField(fields["title"], "title", 255, true)
	body, bodyIssues := textField(fields["body"], "body", 50000, true)
	category, categoryIssues := uuidField(fields["category_id"], "category_id")
	issues = append(append(titleIssues, bodyIssues...), categoryIssues...)
	if len(issues) != 0 {
		return NewThread{}, issues
	}
	return NewThread{Title: *title, Body: *body, CategoryID: category}, nil
}

// DecodeUpdate reads an optional thread patch and preserves category nulls.
func DecodeUpdate(raw json.RawMessage) (UpdateThread, []validation.Issue) {
	fields, issues := objectFields(raw)
	if len(issues) != 0 {
		return UpdateThread{}, issues
	}
	title, titleIssues := textField(fields["title"], "title", 255, false)
	body, bodyIssues := textField(fields["body"], "body", 50000, false)
	category, categoryIssues := uuidField(fields["category_id"], "category_id")
	issues = append(append(titleIssues, bodyIssues...), categoryIssues...)
	input := UpdateThread{Title: title, Body: body, CategoryID: resourcewire.Optional[*string]{Set: fields["category_id"] != nil, Value: category}}
	if value := fields["status"]; value != nil {
		var status Status
		if json.Unmarshal(value, &status) != nil || !validStatus(status) {
			issues = append(issues, enumIssue("status", statuses))
		} else {
			input.Status = &status
		}
	}
	if value := fields["is_pinned"]; value != nil {
		var pinned bool
		if validation.JSONType(value) != "boolean" || json.Unmarshal(value, &pinned) != nil {
			issues = append(issues, typeIssue("is_pinned", "boolean", validation.JSONType(value)))
		} else {
			input.Pinned = &pinned
		}
	}
	return input, issues
}

// DecodeReply reads the public reply schema.
func DecodeReply(raw json.RawMessage) (NewReply, []validation.Issue) {
	fields, issues := objectFields(raw)
	if len(issues) != 0 {
		return NewReply{}, issues
	}
	body, bodyIssues := textField(fields["body"], "body", 20000, true)
	parent, parentIssues := uuidField(fields["parent_reply_id"], "parent_reply_id")
	issues = append(bodyIssues, parentIssues...)
	if len(issues) != 0 {
		return NewReply{}, issues
	}
	return NewReply{Body: *body, ParentID: parent}, nil
}

// DecodeVote accepts the two literal values in the voting contract.
func DecodeVote(raw json.RawMessage) (int64, []validation.Issue) {
	fields, issues := objectFields(raw)
	if len(issues) != 0 {
		return 0, issues
	}
	var value float64
	if json.Unmarshal(fields["value"], &value) != nil || (value != 1 && value != -1) {
		return 0, []validation.Issue{{Field: "value", Code: "invalid_union", Message: "Invalid input"}}
	}
	return int64(value), nil
}

// DecodeQuery reads the wire filters and JavaScript-style numeric coercions.
func DecodeQuery(values url.Values) (Query, []validation.Issue) {
	input := Query{Page: 1, Limit: 25}
	var issues []validation.Issue
	if categories := values["category_id"]; len(categories) != 0 {
		switch {
		case len(categories) != 1:
			issues = append(issues, typeIssue("category_id", "string", "array"))
		case !validation.IsRFC9562UUID(categories[0]):
			issues = append(issues, validation.Issue{Field: "category_id", Code: "invalid_format", Message: "Invalid UUID"})
		default:
			input.CategoryID = categories[0]
		}
	}
	for _, field := range []struct {
		name    string
		choices []string
	}{{"status", statuses}, {"sort", sorts}} {
		value := values[field.name]
		if len(value) == 0 {
			continue
		}
		if len(value) != 1 || !slices.Contains(field.choices, value[0]) {
			issues = append(issues, enumIssue(field.name, field.choices))
		} else if field.name == "status" {
			input.Status = Status(value[0])
		} else {
			input.Sort = value[0]
		}
	}
	for _, field := range []struct {
		name   string
		target *int
		max    int
	}{{"page", &input.Page, 0}, {"limit", &input.Limit, 100}} {
		value := values[field.name]
		if len(value) == 0 {
			continue
		}
		number := math.NaN()
		if len(value) == 1 {
			number = validation.QueryNumber(value[0])
		}
		parsed, problems := validation.BoundedInteger(field.name, number, validation.IntegerBounds{Min: 1, Max: field.max})
		issues = append(issues, problems...)
		if len(problems) == 0 {
			*field.target = parsed
		}
	}
	return input, issues
}

func objectFields(raw json.RawMessage) (requestFields, []validation.Issue) {
	var fields requestFields
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, []validation.Issue{typeIssue("", "object", validation.JSONType(raw))}
	}
	return fields, nil
}

func textField(raw json.RawMessage, field string, limit int, required bool) (*string, []validation.Issue) {
	kind := validation.JSONType(raw)
	if kind == "undefined" && !required {
		return nil, nil
	}
	if kind != "string" {
		return nil, []validation.Issue{typeIssue(field, "string", kind)}
	}
	value, issues := validation.OptionalString(raw, field, limit)
	if len(issues) == 0 && *value == "" {
		issues = []validation.Issue{{Field: field, Code: "too_small", Message: "Too small: expected string to have >=1 characters"}}
	}
	return value, issues
}

func uuidField(raw json.RawMessage, field string) (*string, []validation.Issue) {
	kind := validation.JSONType(raw)
	if kind == "undefined" || kind == "null" {
		return nil, nil
	}
	if kind != "string" {
		return nil, []validation.Issue{typeIssue(field, "string", kind)}
	}
	var value string
	if json.Unmarshal(raw, &value) != nil || !validation.IsRFC9562UUID(value) {
		return nil, []validation.Issue{{Field: field, Code: "invalid_format", Message: "Invalid UUID"}}
	}
	return &value, nil
}

func enumIssue(field string, values []string) validation.Issue {
	quoted := make([]string, len(values))
	for index, value := range values {
		quoted[index] = strconv.Quote(value)
	}
	return validation.Issue{Field: field, Code: "invalid_value", Message: "Invalid option: expected one of " + strings.Join(quoted, "|")}
}

func typeIssue(field, expected, received string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
}
