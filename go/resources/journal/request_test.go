package journal

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestJournalDecodeInput(t *testing.T) {
	raw := json.RawMessage(`{"title":"","body":"go entry","tags":[],"mood":"low","Title":"go ignore","is_private":false}`)
	input, issues := DecodeInput(raw, true)
	if len(issues) != 0 || !input.Title.Set || input.Title.Value == nil || *input.Title.Value != "" ||
		!input.Body.Set || input.Body.Value == nil || *input.Body.Value != "go entry" ||
		!input.Tags.Set || input.Tags.Value == nil || len(input.Tags.Value) != 0 ||
		input.Mood.Value == nil || *input.Mood.Value != Low {
		t.Fatalf("valid input changed: %+v, %+v", input, issues)
	}
	if _, issues := DecodeInput([]byte(`{}`), false); len(issues) != 0 {
		t.Fatalf("partial update rejected: %+v", issues)
	}
	if _, issues := DecodeInput([]byte(`{}`), true); len(issues) != 1 || issues[0].Field != "body" || issues[0].Code != "invalid_type" {
		t.Fatalf("missing create body returned %+v", issues)
	}
	tooMany := `{"body":"go entry","tags":[` + strings.Repeat(`null,`, 50) + `null]}`
	if _, issues := DecodeInput([]byte(tooMany), true); len(issues) != 1 || issues[0].Field != "tags" || issues[0].Code != "too_big" {
		t.Fatalf("array limit returned %+v", issues)
	}
	tooLong := `{"body":"go entry","title":"` + strings.Repeat("😊", 121) + `"}`
	if _, issues := DecodeInput([]byte(tooLong), true); len(issues) != 1 || issues[0].Field != "title" || issues[0].Code != "too_big" {
		t.Fatalf("UTF-16 length limit returned %+v", issues)
	}
}
