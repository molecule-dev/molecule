package review

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestReviewValidationMatchesTypeScript(t *testing.T) {
	fixture := []struct {
		raw      string
		creating bool
		want     []validation.Issue
	}{
		{"[]", true, []validation.Issue{{Field: "", Message: "Invalid input: expected object, received array", Code: "invalid_type"}}},
		{`{"rating":7,"title":"","body":null}`, true, []validation.Issue{
			{Field: "rating", Message: "Too big: expected number to be <=5", Code: "too_big"},
			{Field: "title", Message: "Too small: expected string to have >=1 characters", Code: "too_small"},
			{Field: "body", Message: "Invalid input: expected string, received null", Code: "invalid_type"},
		}},
		{`{"rating":1.5,"title":"` + strings.Repeat("🙂", 101) + `","body":true}`, true, []validation.Issue{
			{Field: "rating", Message: "Invalid input: expected int, received number", Code: "invalid_type"},
			{Field: "body", Message: "Invalid input: expected string, received boolean", Code: "invalid_type"},
		}},
		{`{"title":null}`, false, []validation.Issue{{Field: "title", Message: "Invalid input: expected string, received null", Code: "invalid_type"}}},
		{`{}`, false, nil},
	}
	for index, sample := range fixture {
		_, issues := DecodeInput(json.RawMessage(sample.raw), sample.creating)
		if !slices.Equal(issues, sample.want) {
			t.Fatalf("fixture %d diagnostics diverged from the pinned review schema: %v", index, issues)
		}
	}
	accepted, issues := DecodeInput(json.RawMessage(`{"rating":3,"title":"`+strings.Repeat("🙂", 200)+`","body":"Go review"}`), true)
	if len(issues) != 0 || !valid(accepted) || accepted.Rating == nil || *accepted.Rating != 3 {
		t.Fatal("typed service did not accept the same full-length title as the wire schema")
	}
	_, issues = DecodeInput(json.RawMessage(`{"title":"`+strings.Repeat("🙂", 201)+`"}`), false)
	if len(issues) != 1 || issues[0].Code != "too_big" {
		t.Fatal("update did not cap title length at the public limit")
	}
}
