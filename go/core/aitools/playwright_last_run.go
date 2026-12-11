package aitools

import (
	"encoding/json"
	"slices"

	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

// PlaywrightLastRun is Playwright's native selection record for a failed-only run.
type PlaywrightLastRun struct {
	Status      string   `json:"status"`
	FailedTests []string `json:"failedTests"`
}

// NormalizePlaywrightLastRun reads native test IDs and includes all members of
// any selected serial group. A nil result leaves the next run unfiltered.
func NormalizePlaywrightLastRun(text string, known, observed [][]string) *PlaywrightLastRun {
	if _, tooLong := wiretext.Prefix(text, 200_000); tooLong {
		return nil
	}
	var record map[string]json.RawMessage
	var failedTests []json.RawMessage
	if json.Unmarshal([]byte(text), &record) != nil || json.Unmarshal(record["failedTests"], &failedTests) != nil {
		return nil
	}
	ids := make([]string, 0, len(failedTests))
	for _, raw := range failedTests {
		var id string
		if json.Unmarshal(raw, &id) == nil && validPlaywrightTestID(id) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	groups := mergePlaywrightSerialGroups(known, observed)
	seen := make(map[string]bool)
	failed := make([]string, 0, len(ids))
	for _, id := range ids {
		members := []string{id}
		if index := slices.IndexFunc(groups, func(group []string) bool { return slices.Contains(group, id) }); index >= 0 {
			members = groups[index]
		}
		for _, member := range members {
			if !seen[member] {
				seen[member] = true
				failed = append(failed, member)
			}
		}
	}
	return &PlaywrightLastRun{Status: "failed", FailedTests: failed}
}

func validPlaywrightTestID(id string) bool {
	_, tooLong := wiretext.Prefix(id, 200)
	return id != "" && !tooLong
}

func mergePlaywrightSerialGroups(known, observed [][]string) [][]string {
	var groups [][]string
	for _, source := range [][][]string{known, observed} {
		for _, group := range source {
			members := make(map[string]bool)
			for _, id := range group {
				if validPlaywrightTestID(id) {
					members[id] = true
				}
			}
			if len(members) < 2 {
				continue
			}
			remaining := groups[:0]
			var joined []string
			included := make(map[string]bool)
			appendMember := func(id string) {
				if !included[id] {
					included[id] = true
					joined = append(joined, id)
				}
			}
			for _, previous := range groups {
				if slices.ContainsFunc(previous, func(id string) bool { return members[id] }) {
					for _, id := range previous {
						appendMember(id)
					}
				} else {
					remaining = append(remaining, previous)
				}
			}
			for _, id := range group {
				if members[id] {
					appendMember(id)
				}
			}
			groups = append(remaining, joined)
		}
	}
	return groups
}
