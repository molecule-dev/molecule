package template

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
)

func TestTemplateVariableSubstitution(t *testing.T) {
	declared := []Variable{
		{Name: "title", DefaultValue: json.RawMessage(`"Go title"`)},
		{Name: "count", DefaultValue: json.RawMessage(`2`)},
		{Name: "required", Required: new(true)},
	}
	supplied := Values{"title": nil, "count": json.RawMessage(`null`), "enabled": json.RawMessage(`false`)}
	merged := MergeVariableValues(declared, supplied)
	if string(merged["title"]) != `"Go title"` || string(merged["count"]) != "null" || len(merged) != 3 {
		t.Fatal("defaults, omission and explicit null were not resolved independently")
	}
	text, missing, err := SubstituteString("{{\u00a0title\ufeff}} {{count}}/{{enabled}} {{absent}} {{absent}}", merged)
	if err != nil || text != "Go title /false {{absent}} {{absent}}" || !slices.Equal(missing, []string{"absent"}) {
		t.Fatalf("string substitution = %q, %v, %v", text, missing, err)
	}
	const snapshot = `{"{{untouched_key}}":["{{title}}", "{{unknown}}", false, 2, null]}`
	instance, err := Instantiate(json.RawMessage(snapshot), declared, supplied)
	if err != nil || !slices.Equal(instance.MissingVariables, []string{"unknown", "required"}) {
		t.Fatalf("template instantiation missing names = %v, %v", instance.MissingVariables, err)
	}
	payload, err := json.Marshal(instance.Payload)
	if err != nil || string(payload) != `{"{{untouched_key}}":["Go title","{{unknown}}",false,2,null]}` {
		t.Fatalf("template instantiation changed keys or scalars: %s, %v", payload, err)
	}
	merged["title"][1] = 'X'
	merged["enabled"][0] = 'X'
	if string(declared[0].DefaultValue) != `"Go title"` || string(supplied["enabled"]) != "false" {
		t.Fatal("variable merging retained writable input buffers")
	}
	var invalid *InvalidInput
	if _, _, err := SubstituteString("{{field}}", Values{"field": json.RawMessage(`{}`)}); !errors.As(err, &invalid) || invalid.Field != "variables.field" {
		t.Fatal("nonprimitive substitution produced a value")
	}
}
