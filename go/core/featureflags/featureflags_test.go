package featureflags

import (
	"encoding/json"
	"testing"
)

func TestTargetingContract(t *testing.T) {
	tests := []struct {
		name       string
		rule       Rule
		attributes map[string]any
		want       bool
	}{
		{"number-forms", Rule{"value", Equal, json.Number("3")}, map[string]any{"value": 3}, true},
		{"no-coercion", Rule{"value", Equal, "3"}, map[string]any{"value": 3}, false},
		{"explicit-null", Rule{"value", Equal, nil}, map[string]any{"value": nil}, true},
		{"unspecified", Rule{"value", Equal, nil}, nil, false},
		{"not-equal", Rule{"value", NotEqual, 4}, map[string]any{"value": 3}, true},
		{"member", Rule{"value", In, []string{"team", "solo"}}, map[string]any{"value": "team"}, true},
		{"absent", Rule{"value", NotIn, []string{"blocked"}}, map[string]any{"value": "team"}, true},
		{"invalid-list", Rule{"value", NotIn, "blocked"}, map[string]any{"value": "team"}, false},
		{"greater", Rule{"value", Greater, 4.5}, map[string]any{"value": 5}, true},
		{"less", Rule{"value", Less, 4.5}, map[string]any{"value": 4}, true},
		{"no-string-comparison", Rule{"value", Less, "c"}, map[string]any{"value": "b"}, false},
		{"unknown", Rule{"value", Operator("invalid"), 3}, map[string]any{"value": 3}, false},
		{"object-equality", Rule{"value", Equal, map[string]any{"a": 1}}, map[string]any{"value": map[string]any{"a": 1}}, false},
	}
	for _, sample := range tests {
		t.Run(sample.name, func(t *testing.T) {
			flag := Definition{Enabled: true, Rules: []Rule{sample.rule}}
			if got := Evaluate(flag, &Context{Attributes: sample.attributes}); got != sample.want {
				t.Fatalf("got %t, want %t", got, sample.want)
			}
		})
	}
	pct := 68.5
	flag := Definition{Name: "checkout", Enabled: true, Percentage: &pct}
	if !Evaluate(flag, nil) || !Evaluate(flag, &Context{UserID: "go-😀"}) || Evaluate(flag, &Context{UserID: "go-sara"}) {
		t.Fatal("rollout did not match JavaScript's UTF-16 bucket")
	}
	pct = 0
	if !Evaluate(flag, &Context{}) || Evaluate(flag, &Context{UserID: "go-😀"}) {
		t.Fatal("zero-percent rollout evaluation differed with or without a user")
	}
	flag.Enabled = false
	if Evaluate(flag, nil) || Evaluate(flag, &Context{}) {
		t.Fatal("global off switch was ignored")
	}
}
