package review

import (
	"encoding/json"
	"strconv"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeInput validates the create or update wire shape before any database access.
func DecodeInput(raw json.RawMessage, creating bool) (Input, []validation.Issue) {
	invalidType := func(field, expected, received string) validation.Issue {
		return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + received}
	}
	var fields map[string]json.RawMessage
	if kind := validation.JSONType(raw); kind != "object" || json.Unmarshal(raw, &fields) != nil || fields == nil {
		return Input{}, []validation.Issue{invalidType("", "object", kind)}
	}
	var input Input
	var issues []validation.Issue
	if value, present := fields["rating"]; creating || present {
		if kind := validation.JSONType(value); kind != "number" {
			issues = append(issues, invalidType("rating", "number", kind))
		} else {
			number, _ := strconv.ParseFloat(string(value), 64)
			rating, errors := validation.BoundedInteger("rating", number, validation.IntegerBounds{Min: 1, Max: 5})
			issues = append(issues, errors...)
			input.Rating = &rating
		}
	}
	for _, field := range []struct {
		name   string
		limit  int
		target **string
	}{{"title", 200, &input.Title}, {"body", 10000, &input.Body}} {
		raw, present := fields[field.name]
		if !creating && !present {
			continue
		}
		if kind := validation.JSONType(raw); kind != "string" {
			issues = append(issues, invalidType(field.name, "string", kind))
			continue
		}
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			issues = append(issues, invalidType(field.name, "string", validation.JSONType(raw)))
			continue
		}
		switch length := utf8.RuneCountInString(text); {
		case length == 0:
			issues = append(issues, validation.Issue{Field: field.name, Code: "too_small", Message: "Too small: expected string to have >=1 characters"})
		case length > field.limit:
			issues = append(issues, validation.Issue{Field: field.name, Code: "too_big",
				Message: "Too big: expected string to have <=" + strconv.Itoa(field.limit) + " characters"})
		}
		*field.target = &text
	}
	if len(issues) > 0 {
		return Input{}, issues
	}
	return input, nil
}
