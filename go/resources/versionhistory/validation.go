package versionhistory

import (
	"encoding/json"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

type Input struct {
	Snapshot json.RawMessage
	Reason   *string
}

// ParseInput validates creation or restoration payloads with the wire field diagnostics.
func ParseInput(data map[string]json.RawMessage, snapshotRequired bool) (Input, []validation.Issue) {
	input := Input{Snapshot: data["snapshot"]}
	var issues []validation.Issue
	if snapshotRequired {
		var value any
		if json.Unmarshal(input.Snapshot, &value) != nil {
			issues = append(issues, validation.Issue{Field: "snapshot", Code: "invalid_union", Message: "Invalid input"})
		}
	}
	reason, problems := validation.OptionalString(data["reason"], "reason", 2000)
	input.Reason = reason
	return input, append(issues, problems...)
}
