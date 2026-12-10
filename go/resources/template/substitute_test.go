package template

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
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

func TestTemplateMissingVariablesFollowPublishedOrder(t *testing.T) {
	const snapshot = `{"10":"{{tenth}}","label":"{{regular}}","2":["{{replaced}}"],"4294967295":"{{ordinary}}","2":"{{second}}","01":"{{leading}}"}`
	result, err := Instantiate(json.RawMessage(snapshot), nil, nil)
	if err != nil || !slices.Equal(result.MissingVariables, []string{"second", "tenth", "regular", "ordinary", "leading"}) {
		t.Fatal("template missing names did not follow property order and duplicate-key semantics")
	}
	t.Run("published_instantiator", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_TEMPLATE_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned TypeScript template resource")
		}
		if !filepath.IsAbs(reference) {
			t.Fatal("use an absolute path for the pinned template resource")
		}
		const script = `
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [dir,snapshot] = process.argv.slice(1);
const file = join(dir,'node_modules','@molecule','api-resource-template','dist','index.js');
const {instantiateTemplate} = await import(pathToFileURL(file));
const result = instantiateTemplate({snapshot:JSON.parse(snapshot),variables:[]});
process.stdout.write(JSON.stringify(result.missingVariables));
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, snapshot)
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		wire, err := command.Output()
		var expected []string
		if err != nil || json.Unmarshal(wire, &expected) != nil || !slices.Equal(result.MissingVariables, expected) {
			t.Fatal("template missing names differed from the published instantiator")
		}
	})
}
