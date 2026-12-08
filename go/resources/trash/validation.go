package trash

import (
	"encoding/json"
	"math"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ParseInput validates the snapshot payload before a handler attempts a write.
func ParseInput(data map[string]json.RawMessage) (Input, []validation.Issue) {
	input := Input{Snapshot: data["snapshot"]}
	var issues []validation.Issue
	if !json.Valid(input.Snapshot) {
		issues = append(issues, validation.Issue{Field: "snapshot", Code: "invalid_union", Message: "Invalid input"})
	}
	reason, problems := validation.OptionalString(data["reason"], "reason", 2000)
	input.Reason = reason
	issues = append(issues, problems...)
	if raw, present := data["ttlMs"]; present && validation.JSONType(raw) != "null" {
		if kind := validation.JSONType(raw); kind != "number" {
			issues = append(issues, invalidType("ttlMs", "number", kind))
		} else {
			var value json.Number
			number := math.NaN()
			if json.Unmarshal(raw, &value) == nil {
				number, _ = value.Float64()
			}
			parsed, problems := validation.BoundedInteger("ttlMs", number, validation.IntegerBounds{ExclusiveMin: true})
			if len(problems) != 0 {
				issues = append(issues, problems...)
			} else {
				millis := int64(parsed)
				input.TTLMillis = &millis
			}
		}
	}
	return input, issues
}

func invalidType(field, expected, actual string) validation.Issue {
	return validation.Issue{Field: field, Code: "invalid_type", Message: "Invalid input: expected " + expected + ", received " + actual}
}
